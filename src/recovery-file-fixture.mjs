import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout, jobDirectory, caseId, pairCountText] = process.argv.slice(2);
assert(isAbsolute(checkout ?? '') && isAbsolute(jobDirectory ?? ''), '需要客户端和用例目录绝对路径');
assert(['FILE-RETRY-PARTIAL', 'FILE-OUTBOX-COLLISION', 'FILE-DELIVERY-HTTP'].includes(caseId), '未知文件回归用例');
const pairCount = Number(pairCountText ?? '12');
assert(Number.isSafeInteger(pairCount) && pairCount >= 1 && pairCount <= 100, '无效的并发对照次数');

const root = resolve(checkout);
const evidenceRoot = await realpath(jobDirectory);
const runId = randomUUID().slice(0, 8);
const sandbox = await mkdtemp(join(evidenceRoot, 'file-fixture-'));
const workspace = join(sandbox, 'workspace');
const directoryName = '2026-12-03-14-00-00';
const directory = join(workspace, directoryName);
const dataDir = join(sandbox, 'runtime-data');
await mkdir(directory, { recursive: true });
await mkdir(dataDir);
process.env.MOBILEWORK_DATA_DIR = dataDir;
process.env.MOBILEWORK_TOKEN_STORE = join(dataDir, 'tokens.json');

const sessionId = 'ses_file_' + runId;
const workspaceId = 'ws_file_' + runId;
const query = '?sessionId=' + encodeURIComponent(sessionId);
const withPath = file => query + '&path=' + encodeURIComponent(file);
const token = randomUUID();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const filename = 'receipt.md';
const body = Buffer.from('# 测试交付\n' + runId + '\n', 'utf8');
const bodyHash = hash(body);
const report = {
  caseId, runId, version: Bun.version, startedAt: new Date().toISOString(),
  workspaceId, sessionId, checks: {}, trace: [],
};
const check = (name, passed, observed) => { report.checks[name] = { passed: Boolean(passed), observed }; };
const load = file => import(pathToFileURL(join(root, file)).href);

let service, engine, registered;
let step;
async function request(route, options={}) {
  const response = await fetch('http://127.0.0.1:' + service.port + '/workspace/' + workspaceId + route, {
    ...options, headers: { Authorization: 'Bearer ' + token, Connection: 'close' },
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const evidence = { step, route, method: options.method ?? 'GET', status: response.status, at: new Date().toISOString() };
  report.trace.push(evidence);
  return { response, evidence };
}

async function startService(maxBytes, port = 0) {
  const [{startServer}, {initializeServerFileScope}, {SESSION_SUBDIR_MAP_FILE}] = await Promise.all([
    load('apps/server/src/server.ts'), load('apps/server/src/server-file-scope.ts'), load('apps/server/src/session-subdir-map.ts'),
  ]);
  await writeFile(join(workspace, SESSION_SUBDIR_MAP_FILE), JSON.stringify({
    version: 1, sessions: { [sessionId]: directoryName }, pending: [],
  }));
  engine ??= Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== '/session/' + sessionId + '/message') {
        return Response.json({ code: 'not_found' }, { status: 404 });
      }
      return Response.json(registered ? [{
        info: { id: 'msg_file_receipt', sessionID: sessionId, role: 'assistant', time: { created: 100 } },
        parts: [{ id: 'prt_file_receipt', messageID: 'msg_file_receipt', sessionID: sessionId,
          type: 'tool', tool: 'result_file', callID: 'call_file_receipt',
          state: { status: 'completed', input: { output_paths: [filename] },
            output: JSON.stringify(registered), time: { start: 100, end: 101 } } }],
      }] : []);
    },
  });
  const baseUrl = 'http://127.0.0.1:' + engine.port;
  const config = {
    host: '127.0.0.1', port, token, hostToken: randomUUID(), corsOrigins: [],
    configPath: join(sandbox, 'isolated-config.json'),
    workspaces: [{ id: workspaceId, name: 'QA file recovery', path: workspace, preset: 'starter',
      workspaceType: 'local', isDefault: true, baseUrl }],
    authorizedRoots: [workspace], readOnly: false, startedAt: Date.now(),
    tokenSource: 'cli', hostTokenSource: 'cli', logFormat: 'pretty', logRequests: false,
    opencodeBaseUrl: baseUrl, resultFileDeliveryMode: 'source',
  };
  initializeServerFileScope(config, { ...process.env, MOBILEWORK_INBOX_MAX_BYTES: String(maxBytes), MOBILEWORK_INBOX_ENABLED: '1' });
  service = await startServer(config);
}

async function upload(file) {
  const form = new FormData();
  form.append('file', file);
  const { response, evidence } = await request('/inbox' + query, { method: 'POST', body: form });
  const reply = await response.json();
  Object.assign(evidence, { file: file.name, causeCode: reply.causeCode ?? reply.code ?? null, path: reply.path ?? null });
  if (!response.ok) throw Object.assign(Error('上传失败'), { status: response.status });
  return reply.path;
}

async function attachmentRetry() {
  const { buildAttachmentParts, AttachmentUploadError, createAttachmentUploadReuse, extractAttachmentFilePaths } =
    await load('apps/app/src/react-app/domains/session/sync/prompt-attachment-parts.ts');
  if (typeof createAttachmentUploadReuse !== 'function') {
    report.blocked = true;
    throw Error('当前被测客户端分支未导出 createAttachmentUploadReuse，附件上传复用能力尚未合入');
  }
  const files = [new File(['keep ' + runId], 'a.txt', { type: 'text/plain' }),
    new File(['large ' + runId + ' '.repeat(64)], 'b.txt', { type: 'text/plain' })];
  const attachments = files.map(file => ({ id: file.name, kind: 'file', name: file.name, file, mimeType: file.type }));
  const caps = { image: false, video: false };
  step = 'partial';
  await startService(32);
  const port = service.port;
  const scope = { mountedBaseUrl: 'http://127.0.0.1:' + port + '/workspace/' + workspaceId, workspaceId, sessionId };
  const uploadReuse = createAttachmentUploadReuse();
  const assertCurrent = () => assert.equal(service?.port, port);
  const inflight = [];
  let firstError;
  try {
    const uploadFile = uploadReuse.bind(scope, assertCurrent, file => {
      const promise = upload(file);
      inflight.push(promise);
      return promise;
    });
    await buildAttachmentParts({ attachments, caps, uploadFile });
  } catch (error) { firstError = error; }
  const [a, b] = await Promise.allSettled(inflight);
  const initialA = a?.status === 'fulfilled' ? a.value : null;
  const statuses = Object.fromEntries(report.trace.filter(row => row.step === 'partial').map(row => [row.file, row.status]));
  const inbox = initialA && dirname(join(directory, initialA));
  if (inbox) assert(inbox.startsWith(directory + (process.platform === 'win32' ? '\\' : '/')), '夹具 inbox 路径不在会话目录下');
  const firstNames = inbox ? await readdir(inbox) : [];
  check('partialFailureStopsPayloadAndRetainsOnlyUploadedA',
    statuses['a.txt'] === 200 && statuses['b.txt'] === 413 && b?.status === 'rejected' &&
    firstError instanceof AttachmentUploadError && firstError.reason === 'too_large' &&
    firstError.fileName === files[1].name && firstNames.length === 1 && firstNames[0] === files[0].name,
    { statuses, error: firstError?.name, reason: firstError?.reason, successfulPath: initialA, names: firstNames });
  if (!report.checks.partialFailureStopsPayloadAndRetainsOnlyUploadedA.passed) return;

  await service.stop(true);
  service = undefined;
  step = 'retry';
  await startService(256, port);
  const retry = await buildAttachmentParts({ attachments, caps, uploadFile: uploadReuse.bind(scope, assertCurrent, upload) });
  const afterRetry = await readdir(inbox);
  const markers = extractAttachmentFilePaths(retry.leadingText?.text ?? '');
  const expectedHashes = await Promise.all(files.map(async file => hash(Buffer.from(await file.arrayBuffer()))));
  const returnedHashes = await Promise.all(retry.routedPaths.map(async relativePath => {
    const { response } = await request('/files/raw' + withPath(relativePath));
    return response.ok ? hash(Buffer.from(await response.arrayBuffer())) : null;
  }));
  check('retryCarriesBothOriginalFilesInOrder', retry.routedFileCount === 2 &&
    markers.length === 2 && markers.every((value, index) => value === retry.routedPaths[index]) &&
    returnedHashes.length === 2 && returnedHashes.every((value, index) => value === expectedHashes[index]),
    { routedPaths: retry.routedPaths, expectedHashes, returnedHashes });
  const retryUploads = report.trace.filter(row => row.step === 'retry' && row.method === 'POST')
    .map(({file, status}) => ({file, status}));
  check('retryReusesSuccessfulUploadWithoutDuplicate',
    retry.routedPaths[0] === initialA && afterRetry.length === 2 &&
    retryUploads.length === 1 && retryUploads[0].file === files[1].name && retryUploads[0].status === 200,
    { initialA, retryA: retry.routedPaths[0], names: afterRetry, retryUploads });
}

async function register(relativePaths, session, mode, previous) {
  const { registerResultFiles } = await load('apps/server/src/mobilecoder-plugins/result-file-register.ts');
  return registerResultFiles({ worktree: directory, sessionId: session, outputPaths: relativePaths, deliveryMode: mode, previous });
}

async function delivery() {
  step = 'source-delivery';
  await startService(256);
  const { response: before } = await request('/artifacts' + query);
  assert.equal(before.status, 200);
  const prior = (await before.json()).items;
  await writeFile(join(directory, filename), body);
  registered = await register([filename], sessionId, 'source');
  const { response: listing } = await request('/artifacts' + query);
  assert.equal(listing.status, 200);
  const { items } = await listing.json();
  const item = items.find(item => item.path === filename);
  check('registeredOnlyOnceInSession', prior.length === 0 && registered.skipped.length === 0 &&
    registered.files.length === 1 && items.length === 1 && Boolean(item?.id), { itemCount: items.length, artifactId: item?.id });
  if (!report.checks.registeredOnlyOnceInSession.passed) return;

  const { response: preview } = await request('/files/content' + withPath(filename));
  const { response: raw } = await request('/files/raw' + withPath(filename));
  const { response: byId } = await request('/artifacts/' + encodeURIComponent(item.id) + query);
  const previewText = preview.ok ? (await preview.json()).content : null;
  const previewSha = typeof previewText === 'string' ? hash(Buffer.from(previewText, 'utf8')) : null;
  const rawSha = raw.ok ? hash(Buffer.from(await raw.arrayBuffer())) : null;
  const downloadSha = byId.ok ? hash(Buffer.from(await byId.arrayBuffer())) : null;
  check('sourceListingPreviewAndDownloadAgreeWithDisk',
    [previewSha, rawSha, downloadSha].every(value => value === bodyHash),
    { previewSha, rawSha, downloadSha, expectedSha: bodyHash, artifactId: item.id });
}

async function collision() {
  step = 'outbox';
  await writeFile(join(directory, filename), body);
  const pairResults = [];
  for (let index = 0; index < pairCount; index++) {
    const pairSession = sessionId + '_pair_' + index;
    const receipts = await Promise.all([filename, join(directory, filename)].map(value => register([value], pairSession, 'outbox')));
    const targets = new Set(receipts.flatMap(result => result.files.map(file => file.target)));
    const notes = receipts.flatMap(result => result.skipped.map(({ reason }) => ({
      code: /^[A-Z_]+/.exec(reason)?.[0] ?? 'other',
      operation: /, (rename|copyfile|stat|mkdir) /i.exec(reason)?.[1] ?? 'unknown',
    })));
    const targetSha = targets.size === 1 ? hash(await readFile(join(directory, [...targets][0]))) : null;
    pairResults.push({ index, successfulReceipts: receipts.filter(result => result.ok).length,
      targetCount: targets.size, targetShaMatches: targetSha === bodyHash, skipped: notes });
  }
  const failures = pairResults.filter(row => row.successfulReceipts !== 2 || row.skipped.length ||
    row.targetCount !== 1 || !row.targetShaMatches).length;
  check('outboxConcurrentBothReceiptsStable', failures === 0,
    { pairs: pairCount, failures, pairsWithRenameEperm: pairResults.filter(row =>
      row.skipped.some(note => note.code === 'EPERM' && note.operation === 'rename')).length, pairResults });

  const serial = await register([filename], sessionId, 'outbox');
  const replay = await register([join(directory, filename)], sessionId, 'outbox', serial.files);
  const same = replay.files[0];
  check('outboxSerialPathVariantKeepsIdentity', serial.ok && replay.ok && replay.skipped.length === 0 &&
    Boolean(same?.target && same.target === serial.files[0]?.target && same.delivered === serial.files[0]?.delivered) &&
    hash(await readFile(join(directory, same.target))) === bodyHash, { stableDeliveryPath: same?.delivered, expectedSha: bodyHash });

  const distinctPaths = ['control-a/' + filename, 'control-b/' + filename];
  const distinctBodies = distinctPaths.map((value, index) => Buffer.from(value + ' ' + index));
  await Promise.all(distinctPaths.map(async (value, index) => {
    const full = join(directory, value);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, distinctBodies[index]);
  }));
  const distinct = await Promise.all(distinctPaths.map(value => register([value], sessionId + '_distinct', 'outbox')));
  const targets = distinct.map(receipt => receipt.files[0]?.target);
  const hashes = await Promise.all(targets.map(value => value ? readFile(join(directory, value)).then(hash) : null));
  check('outboxDistinctSourcesWithSameNameCanRunInParallel',
    distinct.every(receipt => receipt.ok && receipt.skipped.length === 0) && new Set(targets).size === 2 &&
    hashes.every((value, index) => value === hash(distinctBodies[index])), { targetCount: new Set(targets).size, hashes });
}

try {
  if (caseId === 'FILE-RETRY-PARTIAL') await attachmentRetry();
  else if (caseId === 'FILE-DELIVERY-HTTP') await delivery();
  else await collision();
} catch (error) {
  report.error = error.message ?? String(error);
  report.errorStep = step ?? 'setup';
} finally {
  try {
    try {
      await service?.stop(true);
    } finally {
      engine?.stop(true);
    }
    const verified = await realpath(sandbox);
    assert.equal(dirname(verified), evidenceRoot);
    assert(basename(verified).startsWith('file-fixture-'));
    await rm(verified, { recursive: true, force: true });
  } catch (error) {
    report.cleanupError = error.message ?? String(error);
  }
  report.finishedAt = new Date().toISOString();
  report.status = report.blocked ? 'blocked' :
    report.error || report.cleanupError ? 'error' :
      Object.values(report.checks).every(check => check.passed) ? 'passed' : 'failed';
  await writeFile(join(evidenceRoot, 'file-recovery.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  process.exitCode = report.status === 'passed' ? 0 : 1;
}
