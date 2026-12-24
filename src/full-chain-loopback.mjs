import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loopbackChainLabels as labels } from './full-chain.mjs';
import { cleanText, saveJson } from './storage.mjs';
import { assertPromptDispatch, recoveryFromHeaders, validOperationId } from './submission-receipt.mjs';

const [checkout, destination, runId] = process.argv.slice(2);
assert(path.isAbsolute(checkout ?? '') && path.isAbsolute(destination ?? '') && runId, '需要工作树、证据目录和用例 ID');
const load = file => import(pathToFileURL(path.join(checkout, file)).href);
const evidenceRoot = await realpath(destination);
const workRoot = path.join(evidenceRoot, 'full-chain-loopback');
const workspace = path.join(workRoot, 'workspace');
const directory = path.join(workspace, '2026-12-03-10-00-00');
const runtime = path.join(workRoot, 'runtime-data');
await mkdir(directory, { recursive: true });
await mkdir(runtime, { recursive: true });
process.env.MOBILEWORK_DATA_DIR = runtime;
process.env.MOBILEWORK_TOKEN_STORE = path.join(runtime, 'tokens.json');
process.env.MOBILEWORK_RESULT_FILE_DELIVERY_MODE = 'source';
process.env.MOBILE_CODER_DISABLE_DEFAULT_PLUGINS = '1';
process.env.MOBILE_CODER_DISABLE_EXTERNAL_SKILLS = '1';
process.env.MULTI_PROCESS_ENABLED = 'false';

const marker = 'QA-FLOW-' + randomUUID().slice(0, 8).toUpperCase();
const firstPrompt = '按附件路径处理本题合成输入 FLOW-FIRST-' + runId;
const nextPrompt = '请继续原会话并返回之前读取的校验值 FLOW-NEXT-' + runId;
const filename = 'receipt.md';
const readName = 'flow-input.txt';
const workspaceId = 'ws_flow_' + randomUUID().slice(0, 8);
const decision = 'QA-FLOW-ALLOW';
const modelSpec = { providerID: 'fixture', modelID: 'chat' };
const stages = ['read', 'question', 'write', 'result_file'];
const callIds = Object.fromEntries(stages.map(stage => [stage, 'call_' + randomUUID().replaceAll('-', '').slice(0, 18)]));
const hash = content => createHash('sha256').update(content).digest('hex');
const fileBytes = marker + '\n';
const text = value => typeof value === 'string' ? value : JSON.stringify(value ?? '');
const bodyText = message => (message?.parts ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
const report = {
  runId, caseId: 'FLOW-SESSION-LOOPBACK', workspaceId, flowStatus: 'running',
  checks: labels.map(label => ({ label, status: 'unverified' })),
  turns: [], model: [], http: [], events: [], startedAt: Date.now(),
};
const check = (index, status, detail) => Object.assign(report.checks[index], { status, ...(detail ? { detail } : {}) });
const abort = new AbortController();
const deadline = AbortSignal.timeout(135000);
const signal = AbortSignal.any([abort.signal, deadline]);
const receiptPath = path.join(evidenceRoot, 'full-chain-loopback.json');
let engine, bridge, provider, service, eventJob, requestArgs;
let runningCheck;
let sessionId, firstId, nextId, allocateMessageId, allocatePartId;
let sessionClient, promptClient;
const sdkOptions = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
function sdk(response, target, label) {
  assert.equal(response.response?.status, target, label + ' HTTP ' + response.response?.status +
    (response.error ? ' ' + cleanText(text(response.error)).slice(0, 400) : ''));
  return response.data;
}
async function poll(label, get, budget = 28000) {
  const endAt = Date.now() + budget;
  while (Date.now() < endAt) {
    signal.throwIfAborted();
    const result = await get();
    if (result) return result;
    await Bun.sleep(100);
  }
  throw Object.assign(Error('未观察到' + label), { name: 'TimeoutError' });
}
async function requireCheck(index, operation) {
  runningCheck = index;
  const result = await operation();
  check(index, 'passed');
  await saveJson(receiptPath, report);
  return result;
}

async function verifyCheck(index, operation) {
  try {
    await operation();
    check(index, 'passed');
  } catch (error) {
    check(index, error.code === 'ERR_ASSERTION' ? 'failed' : 'unverified',
      cleanText(error.message ?? String(error)).slice(0, 1500));
  }
  await saveJson(receiptPath, report);
}

function partContent(message) {
  return text(message.content);
}
function serveFixtureModel(requestBody) {
  const messages = requestBody.messages;
  const mostRecent = Array.isArray(messages) ? messages.findLast(item => item.role === 'user') : null;
  if (!mostRecent || !requestArgs) return { error: 'Unknown fixture input' };
  const belongs = partContent(mostRecent);
  const tools = messages.filter(item => item.role === 'tool');
  const previous = Object.fromEntries(stages.map(stage => [stage, tools.findLast(item => item.tool_call_id === callIds[stage])]));
  const returnedRead = !!previous.read && partContent(previous.read).includes(marker);
  const returnedQuestion = !!previous.question && partContent(previous.question).includes(decision);
  if (belongs.includes(nextPrompt)) {
    const history = returnedRead && returnedQuestion && !!previous.result_file;
    report.model.push({ stage: 'follow-up', matchedFixtureText: true, retainedHistory: history, resultCallId: previous.result_file?.tool_call_id });
    return history ? { message: marker, finish: 'stop' } : { error: 'Original tool history unavailable' };
  }
  if (!belongs.includes(firstPrompt)) return { error: 'Unknown fixture turn' };
  if (previous.read && !returnedRead) return { error: 'Read did not return the uploaded marker' };
  if (previous.question && !returnedQuestion) return { error: 'Question reply did not reach the model' };
  const stage = stages.find(name => !previous[name]);
  report.model.push({ stage: stage ?? 'terminal', matchedFixtureText: true, priorCallIds: stages.filter(name => previous[name]).map(name => callIds[name]) });
  if (!stage) return { message: '已登记测试产物', finish: 'stop' };
  if (!requestBody.tools?.some(tool => tool.function?.name === stage)) {
    report.availableTools = (requestBody.tools ?? []).map(tool => tool.function?.name).filter(Boolean);
    return { error: 'Expected tool unavailable: ' + stage };
  }
  return { call: { index: 0, id: callIds[stage], type: 'function',
    function: { name: stage, arguments: JSON.stringify(requestArgs[stage]) } }, finish: 'tool_calls' };
}
function modelResponse(body) {
  const result = serveFixtureModel(body);
  if (result.error) {
    report.modelIssues ??= [];
    report.modelIssues.push(result.error);
    return Response.json({ error: { message: result.error } }, { status: 422 });
  }
  const common = { id: 'qa-flow-' + report.model.length, created: 1, model: body.model };
  const delta = { role: 'assistant', ...(result.call ? { tool_calls: [result.call] } : { content: result.message }) };
  const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 };
  if (!body.stream) return Response.json({ ...common, object: 'chat.completion',
    choices: [{ index: 0, message: delta, finish_reason: result.finish }], usage });
  const frames = [
    { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
    { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: result.finish }], usage },
  ];
  return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } });
}
async function upload(file) {
  const form = new FormData();
  form.append('file', file);
  return workspaceRequest('/inbox', { method: 'POST', body: form });
}
async function workspaceRequest(route, options = {}, query = {}) {
  const url = new URL('/workspace/' + workspaceId + route, 'http://127.0.0.1:' + service.port);
  url.searchParams.set('sessionId', sessionId);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    ...options, signal: options.signal ?? sdkOptions().signal, redirect: 'error', headers: { Authorization: 'Bearer ' + token },
  });
  report.http.push({ scope: 'workspace-server', route, sessionId, method: options.method ?? 'GET', status: response.status });
  assert.equal(response.status, 200, route + ' response');
  return response;
}
const token = randomUUID();
const history = async () => sdk(await sessionClient.session.messages({ sessionID: sessionId, directory }, sdkOptions()), 200, 'read persisted messages');
const sameTurn = messages => messages.filter(message => message.info.role === 'assistant' &&
  message.info.sessionID === sessionId && message.info.parentID === firstId);
function completedTool(messages, stage) {
  const tool = sameTurn(messages).flatMap(message => (message.parts ?? []).filter(part =>
    part.sessionID === sessionId && part.messageID === message.info.id && part.type === 'tool' &&
    part.tool === stage && part.callID === callIds[stage])).at(-1);
  assert.equal(tool?.state?.status, 'completed', stage + ' 未取得同轮工具终态');
  return tool;
}
async function send(prompt, messageId, extra) {
  const submittedAt = Date.now();
  const response = await promptClient.session.promptAsync({
    sessionID: sessionId, directory, messageID: messageId, agent: 'build', model: modelSpec,
    parts: [{ id: allocatePartId(), type: 'text', text: [prompt, extra].filter(Boolean).join('\n') }],
  }, sdkOptions());
  const responseAt = Date.now();
  const run_recovery = response.response?.headers ? recoveryFromHeaders(response.response.headers) : null;
  const operationId = response.response?.headers.get('x-mw-operation-id') ?? null;
  report.http.push({ scope: 'coder-sdk', route: '/workspace/' + workspaceId + '/mobilecoder/session/' + sessionId + '/prompt_async',
    workspaceId, sessionId, messageId, status: response.response?.status, responseAt, operationId, run_recovery,
    operationIdSource: operationId ? 'response_header' : null });
  sdk(response, 204, 'prompt_async response');
  assertPromptDispatch({run_recovery});
  const found = await poll('用户消息持久化 ' + messageId, async () => (await history()).find(item => item.info.role === 'user' &&
    item.info.id === messageId && item.info.sessionID === sessionId && bodyText(item).includes(prompt)));
  report.turns.push({ sessionId, messageID: found.info.id, submitted_at: submittedAt, submission_http_response_at: responseAt, operationId,
    operation_id_source: operationId ? 'response_header' : null,
    run_recovery, promptAccepted: true, status: 'running', index: report.turns.length + 1 });
}
async function terminal(messageId) {
  const { response, messages } = await poll('同一父用户消息的助手终态', async () => {
    const messages = await history();
    const response = messages.findLast(item => item.info.role === 'assistant' &&
      item.info.sessionID === sessionId && item.info.parentID === messageId && !item.info.summary);
    if (response?.info.time?.completed && (response.info.error ||
        (response.info.finish && !['tool-calls', 'unknown'].includes(response.info.finish)))) {
      return { response, messages };
    }
  });
  const turn = report.turns.find(item => item.messageID === messageId);
  const failed = response.info.error || response.info.finish !== 'stop';
  Object.assign(turn, { status: failed ? 'failed' : 'completed', assistant_message_id: response.info.id, ended_at: Date.now() });
  if (failed) throw Error('同轮模型未正常结束：' + cleanText(text(response.info.error ?? response.info.finish)).slice(0, 400));
  return { response, messages };
}

try {
  await requireCheck(0, async () => {
    const { createEngineConnection } = await import('./engine-connection.mjs');
    const { engineProfile, connect } = createEngineConnection(checkout);
    provider = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
        return modelResponse(await request.json());
      },
    });
    const configFile = path.join(workRoot, 'coder-config.json');
    const pluginBundle = await Bun.build({
      entrypoints: [path.join(checkout, 'apps/server/src/mobilecoder-plugins/mobilework-result-file.ts')],
      outdir: path.join(workRoot, 'plugins'), format: 'esm', target: 'node',
    });
    assert.ok(pluginBundle.success && pluginBundle.outputs.length === 1, '无法编译目标工作树的产物登记插件');
    await writeFile(configFile, JSON.stringify({
      model: 'fixture/chat', small_model: 'fixture/chat', enabled_providers: ['fixture'],
      snapshot: false, compaction: { auto: false },
      memory: { auto_recall: false, auto_extract: false, session_memory: false, session_memory_compact: false },
      permission: {
        '*': 'deny', external_directory: 'deny', read: 'allow', question: 'allow',
        // A writable product session asks on other writes. Only the fixture receipt is preauthorized.
        write: { '*': 'ask', 'receipt.md': 'allow', '**/receipt.md': 'allow', '**\\receipt.md': 'allow' },
        result_file: 'allow',
      },
      agent: { title: { disable: true }, summary: { disable: true } },
      plugin: [pathToFileURL(pluginBundle.outputs[0].path).href],
      provider: { fixture: { npm: '@ai-sdk/openai-compatible',
        options: { baseURL: provider.url.origin + '/v1', apiKey: 'local-fixture' },
        models: { chat: { name: 'local chain fixture', tool_call: true, limit: { context: 20000, output: 2048 } } } } },
    }));
    // Seed the product's bundled plugin dependency into this isolated engine before its health probe.
    for (const seedDir of ['mobilecoder-plugin-seed', 'opencode-plugin-seed']) {
      const bundledZod = path.join(checkout, 'apps/desktop/resources', seedDir, 'node_modules/zod');
      if ((await stat(bundledZod).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      }))?.isDirectory()) {
        await cp(bundledZod, path.join(workRoot, 'runtime/config/mobile-coder/node_modules/zod'),
          { recursive: true, dereference: true });
        break;
      }
    }
    const profile = await engineProfile({ MW_EVAL_BUN: process.execPath, MW_EVAL_ENGINE_CONFIG: configFile });
    const [{ createMobileCoderClient }, { Identifier }] = await Promise.all([
      load('vendor/mobile-coder-runtime/node_modules/@mobile-coder/sdk/dist/v2/client.js'),
      load('vendor/mobile-coder-runtime/node_modules/@mobile-coder/engine/src/id/id.ts'),
    ]);
    engine = await connect(profile, { workspace: directory }, workRoot, { protocolFixture: true });
    report.engine = engine.identity;
    bridge = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
      const url = new URL(request.url);
      if (!['GET', 'POST'].includes(request.method) || (request.method === 'POST' && url.pathname === '/session' && sessionId) ||
          !/^\/(?:session(?:\/|$)|event$|global\/event$|question(?:\/|$)|permission$)/.test(url.pathname) ||
          (url.pathname === '/permission' && request.method !== 'GET') ||
          (sessionId && /^\/session\/ses_/.test(url.pathname) && url.pathname.split('/')[2] !== sessionId)) {
        return new Response(null, { status: 404 });
      }
      return engine.request(url.pathname + url.search, { method: request.method,
        ...(request.method === 'POST' ? { body: await request.text() } : {}), signal: request.signal });
    } });
    sessionClient = createMobileCoderClient({ baseUrl: bridge.url.origin, directory });
    const created = sdk(await sessionClient.session.create({ directory, title: '独立完整会话 QA' }, sdkOptions()), 200, 'create session');
    sessionId = created?.id;
    assert.match(sessionId, /^ses_/);
    assert.equal(await realpath(created.directory), await realpath(directory));
    report.sessionId = sessionId;
    allocateMessageId = () => Identifier.ascending('message');
    allocatePartId = () => Identifier.ascending('part');
    const [{ startServer }, { initializeServerFileScope }, { SESSION_SUBDIR_MAP_FILE }] = await Promise.all([
      load('apps/server/src/server.ts'), load('apps/server/src/server-file-scope.ts'), load('apps/server/src/session-subdir-map.ts'),
    ]);
    await writeFile(path.join(workspace, SESSION_SUBDIR_MAP_FILE), JSON.stringify({
      version: 1, sessions: { [sessionId]: path.basename(directory) }, pending: [],
    }));
    const config = {
      host: '127.0.0.1', port: 0, token, hostToken: randomUUID(), corsOrigins: [],
      configPath: path.join(workRoot, 'isolated-server.json'),
      workspaces: [{ id: workspaceId, name: 'QA complete chain', path: workspace, preset: 'starter',
        workspaceType: 'local', isDefault: true, baseUrl: bridge.url.origin }],
      authorizedRoots: [workspace], readOnly: false, startedAt: Date.now(), tokenSource: 'cli',
      hostTokenSource: 'cli', logFormat: 'pretty', logRequests: false,
      opencodeBaseUrl: bridge.url.origin, resultFileDeliveryMode: 'source',
    };
    initializeServerFileScope(config, { ...process.env, MOBILEWORK_INBOX_MAX_BYTES: '4096', MOBILEWORK_INBOX_ENABLED: '1' });
    service = await startServer(config);
    promptClient = createMobileCoderClient({
      baseUrl: 'http://127.0.0.1:' + service.port + '/workspace/' + workspaceId + '/mobilecoder',
      directory, headers: { Authorization: 'Bearer ' + token },
    });
    eventJob = (async () => {
      const result = await sessionClient.event.subscribe({ directory }, { signal, sseMaxRetryAttempts: 0 });
      for await (const event of result.stream) {
        const data = event.properties ?? {};
        const observedSession = data.sessionID ?? data.info?.sessionID ?? data.part?.sessionID;
        if (event.type !== 'server.connected' && observedSession !== sessionId) continue;
        if (event.type.startsWith('question.') || event.type === 'server.connected' || data.part?.callID) {
          report.events.push({ type: event.type, sessionId: observedSession, requestId: data.requestID ?? data.id,
            callId: data.tool?.callID ?? data.part?.callID, assistantId: data.tool?.messageID ?? data.part?.messageID });
        }
      }
    })().catch(error => { if (!abort.signal.aborted) report.sseError = cleanText(error.message); });
  });
  runningCheck = 1;
  const uploaded = await upload(new File([fileBytes], readName, { type: 'text/plain' })).then(response => response.json());
  const attachmentPath = uploaded.path;
  assert.equal(typeof attachmentPath, 'string');
  const relative = path.relative(await realpath(directory), await realpath(path.join(directory, attachmentPath)));
  assert.ok(relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..',
    '附件路径须在本题会话目录内');
  requestArgs = {
    read: { filePath: path.join(directory, attachmentPath).replaceAll('\\', '/') },
    question: { questions: [{ header: 'QA isolation', question: '请选择本题批准值',
      options: [{ label: decision, description: 'QA 继续' }, { label: 'QA-FLOW-STOP', description: 'QA 终止' }] }] },
    write: { filePath: path.join(directory, filename).replaceAll('\\', '/'), content: fileBytes },
    result_file: { output_paths: [filename] },
  };
  firstId = allocateMessageId();
  await requireCheck(2, () => send(firstPrompt, firstId, '会话附件：' + attachmentPath));
  runningCheck = 4;
  const request = await poll('同轮且同 callID 的 question', async () => {
    const pending = sdk(await sessionClient.question.list({ directory }, sdkOptions()), 200, 'list question');
    return pending.find(item => item.sessionID === sessionId && item.tool?.callID === callIds.question);
  });
  assert.equal(sdk(await sessionClient.question.reply({ directory, requestID: request.id, answers: [[decision]] }, sdkOptions()),
    200, 'reply to question'), true);
  report.question = { requestId: request.id, callId: request.tool.callID, assistantId: request.tool.messageID };
  runningCheck = 5;
  const { response: firstAnswer, messages } = await terminal(firstId);
  await verifyCheck(5, async () => {
    const write = completedTool(messages, 'write');
    const registered = completedTool(messages, 'result_file');
    const output = text(registered.state.output);
    let receipt;
    try { receipt = JSON.parse(output); } catch {
      assert.fail('result_file 未返回登记回执：' + cleanText(output).slice(0, 400));
    }
    assert.equal(receipt?.ok, true, 'result_file 未登记产物：' + cleanText(output).slice(0, 400));
    assert.equal(receipt.deliveryMode, 'source');
    assert.deepEqual(registered.state.input.output_paths, [filename]);
    assert.deepEqual(receipt.outputPaths, [filename]);
    assert.deepEqual(receipt.delivered, [filename]);
    assert.equal(receipt.files?.length, 1, '必须持久化唯一一条交付回执');
    const [match] = receipt.files;
    const { filesystemPathKey } = await load('apps/server/src/result-file-contract.ts');
    const expected = await realpath(path.join(directory, filename));
    assert.ok(path.isAbsolute(match.source ?? '') && path.isAbsolute(match.target ?? ''));
    assert.equal(match.deliveryMode, 'source');
    assert.equal(match.delivered, filename);
    assert.equal(await realpath(match.source), expected);
    assert.equal(await realpath(match.target), expected);
    assert.equal(match.key, filesystemPathKey(expected));
    assert.equal(await realpath(write.state.input.filePath), expected);
    assert.equal(write.state.input.content, fileBytes);
    const persistedHash = hash(await readFile(expected));
    assert.equal(persistedHash, hash(fileBytes));
    report.delivery = { writeCallId: write.callID, resultFileCallId: registered.callID, fileKey: match.key,
      writeAssistantId: write.messageID, resultFileAssistantId: registered.messageID, deliveryMode:receipt.deliveryMode,
      assistantId: firstAnswer.info.id, parentId: firstAnswer.info.parentID, sha256: persistedHash };
  });
  if (report.delivery) await verifyCheck(6, async () => {
    const observation = { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) };
    const listing = await workspaceRequest('/artifacts', observation).then(item => item.json());
    const item = listing.items?.find(candidate => candidate.path === filename && candidate.id);
    assert.ok(item && listing.items.filter(candidate => candidate.path === filename).length === 1);
    const { filesystemPathKey } = await load('apps/server/src/result-file-contract.ts');
    assert.equal(filesystemPathKey(await realpath(item.openPath)), report.delivery.fileKey, '列表必须引用同一登记源文件');
    const [preview, download] = await Promise.all([
      workspaceRequest('/files/content', observation, { path: filename }).then(item => item.json()),
      workspaceRequest('/artifacts/' + encodeURIComponent(item.id), observation),
    ]);
    assert.equal(typeof preview.content, 'string', '工作区预览必须返回正文');
    const previewHash = hash(preview.content);
    const downloadHash = hash(Buffer.from(await download.arrayBuffer()));
    assert.equal(previewHash, report.delivery.sha256);
    assert.equal(downloadHash, report.delivery.sha256);
    report.delivery.listingId = item.id;
    report.delivery.previewSha256 = previewHash;
    report.delivery.downloadSha256 = downloadHash;
  });
  runningCheck = 7;
  nextId = allocateMessageId();
  assert.notEqual(firstId, nextId);
  await send(nextPrompt, nextId);
  const { response: nextAnswer } = await terminal(nextId);
  report.flowStatus = 'completed';
  await verifyCheck(7, () => assert.equal(bodyText(nextAnswer).trim(), marker));
  await verifyCheck(1, async () => {
    const stored = await workspaceRequest('/files/raw', {}, { path: attachmentPath });
    report.inbox = { filename: readName, sha256: hash(Buffer.from(await stored.arrayBuffer())) };
    assert.equal(report.inbox.sha256, hash(fileBytes));
  });
  await verifyCheck(3, () => {
    const read = completedTool(messages, 'read');
    assert.ok(text(read.state.output).includes(marker));
  });
  await verifyCheck(4, async () => {
    const question = completedTool(messages, 'question');
    assert.equal(request.tool.messageID, question.messageID);
    assert.ok(text(question.state.output).includes(decision));
    const pending = sdk(await sessionClient.question.list({ directory }, sdkOptions()), 200, 'list answered questions');
    assert.ok(!pending.some(item => item.id === request.id));
    const events = report.events.filter(item => item.sessionId === sessionId && item.requestId === request.id);
    report.question.events = events.map(item => item.type);
    if (!events.some(item => item.type === 'question.asked' && item.callId === callIds.question) ||
        !events.some(item => item.type === 'question.replied')) {
      throw Error('原问题已应答并结束，缺少同一请求的完整 SSE 证据');
    }
  });
  await verifyCheck(8, async () => {
    const submissions = report.http.filter(item => item.scope === 'coder-sdk' && item.status === 204);
    assert.deepEqual(submissions.map(item => item.messageId), [firstId, nextId]);
    const modelStages = report.model.map(item => item.stage);
    assert.deepEqual(modelStages, [...stages, 'terminal', 'follow-up']);
    const lastModel = report.model.at(-2);
    assert.deepEqual(lastModel.priorCallIds, stages.map(stage => callIds[stage]));
    assert.equal(report.model.at(-1).resultCallId, completedTool(messages, 'result_file').callID);
    for (const stage of stages) completedTool(messages, stage);
    report.joins = { sessionId, firstId, nextId, callIds, questionId: report.question.requestId };
  });
  await verifyCheck(9, () => {
    const receipts = report.http.filter(item => item.scope === 'coder-sdk' && item.status === 204);
    assert.equal(receipts.length, 2, '必须有首轮与续问两条 HTTP 204 受理回执');
    for (const [index, receipt] of receipts.entries()) {
      const turn = report.turns[index];
      assert.equal(receipt.workspaceId, workspaceId);
      assert.equal(receipt.sessionId, turn.sessionId);
      assert.equal(receipt.messageId, turn.messageID);
      assert.equal(turn.status, 'completed');
    }
    const invalidRounds = receipts.flatMap((receipt, index) =>
      receipt.operationIdSource !== 'response_header' || !validOperationId(receipt.operationId) ? [index + 1] : []);
    assert.ok(invalidRounds.length === 0, '以下轮次的真实 HTTP 204 未返回有效的 X-MW-Operation-Id：' + invalidRounds.join('、'));
    assert.equal(new Set(receipts.map(item => item.operationId)).size, 2, '首轮与续问的操作 ID 必须不同');
  });
} catch (error) {
  const message = cleanText(error.message ?? String(error)).slice(0, 1500);
  report.error = message;
  if (runningCheck === 0) {
    report.infrastructure = message;
    report.flowStatus = 'blocked';
  } else if (report.flowStatus !== 'completed') {
    report.flowStatus = error.name === 'TimeoutError' ? 'timeout' : 'failed';
    if (runningCheck != null) check(runningCheck, report.flowStatus === 'timeout' ? 'unverified' : 'failed', message);
  }
} finally {
  abort.abort();
  await service?.stop(true).catch(() => {});
  bridge?.stop(true);
  await engine?.close().catch(() => {});
  provider?.stop(true);
  if (eventJob) await Promise.race([eventJob, Bun.sleep(300)]);
  report.finishedAt = Date.now();
  await saveJson(receiptPath, report);
  // This process owns the fixture. Exit after the receipt and shutdown so recovery
  // bookkeeping timers do not keep an otherwise completed case alive.
  process.exit(report.flowStatus === 'completed' && report.checks.every(item => item.status === 'passed') ? 0 : 1);
}
