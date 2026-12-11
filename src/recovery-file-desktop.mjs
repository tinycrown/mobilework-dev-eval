import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { exerciseDesktopJob } from './dev-turn.mjs';
import { evaluate, evaluateReadOnly } from './lib-cdp.mjs';
import { clickReceiptCard, registeredFile } from './special-interaction.mjs';
import { cleanText, errorDetail, saveJson } from './storage.mjs';

const exec = promisify(execFile);
const saveScript = fileURLToPath(new URL('./recovery-file-save.ps1', import.meta.url));
const receiptName = 'desktop-file-recovery.json';
const filename = 'receipt.md';
const fixtureFilename = 'attachment-fixture.txt';
const sha256 = value => createHash('sha256').update(value).digest('hex');

export const fileDeliveryLabels = [
  '本题附件已进入原会话首轮，read 工具读取的文件包含测试标记',
  '原轮写入本题产物并通过 result_file 登记',
  '通过真实工作台交付卡打开对应文件并看到测试标记',
  '从工作台下载到本题隔离目录，下载字节与登记源哈希一致',
  '下载后 UI 续问使用原 sessionID，助手复述同一标记',
];

function mark(special, index, status, detail) {
  Object.assign(special.checks[index], { status, ...(detail ? { detail } : {}) });
}

async function poll(signal, timeoutMs, attempt) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const result = await attempt();
    if (result) return result;
    await sleep(300, undefined, { signal });
  }
  return null;
}

const expression = (fn, args) => '(' + fn.toString() + ')(' + args.map(value => JSON.stringify(value)).join(',') + ')';
const evaluateFn = ({ client, signal }, fn, ...args) => evaluate(client, expression(fn, args), { signal });

export function readFilePreview({ client, signal }, route, marker) {
  return evaluateReadOnly(client, expression(previewControl, [route, filename, marker, 'read']), { signal });
}

export function previewControl(route, name, marker, action) {
  if (location.hash.split('?')[0] !== route) return null;
  const visible = node => node.getClientRects().length > 0;
  const closeLabels = ['关闭 '+name, 'Close '+name];
  const candidates = [...document.querySelectorAll('button[aria-label]')]
    .filter(tab => visible(tab) && closeLabels.includes(tab.getAttribute('aria-label')) && !tab.closest('[data-session-messages]'));
  const matching = [];
  for (const tab of candidates) {
    let panel = tab.parentElement;
    while (panel && panel !== document.body && !panel.querySelector('[data-session-messages]')) {
      if (panel.innerText.includes(marker)) {
        matching.push({tab,panel});
        break;
      }
      panel = panel.parentElement;
    }
  }
  if (matching.length !== 1) return null;
  const {tab,panel}=matching[0];
  const pointFor = node => {
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && node.contains(hit) ? { x, y } : null;
  };
  if (action === 'download') {
    const download = [...panel.querySelectorAll('button[aria-label]')]
      .filter(button => ['下载文件', 'Download artifact'].includes(button.getAttribute('aria-label')) && visible(button) && !button.disabled);
    if (download.length === 0) {
      const trigger=tab.closest('[data-slot="context-menu-trigger"]');
      if (!trigger || !visible(trigger) || [...document.querySelectorAll('[role="menu"]')].some(visible)) return null;
      const point = pointFor(trigger);
      return point && { ...point, source: 'artifact-tab', button: 'right' };
    }
    if (download.length !== 1) return null;
    const point = pointFor(download[0]);
    return point && { ...point, source: 'preview-button', button: 'left' };
  }
  if (action === 'save-from-menu') {
    const menus=[...document.querySelectorAll('[role="menu"][data-slot="context-menu-content"]')].filter(visible);
    if (menus.length !== 1) return null;
    const items=[...menus[0].querySelectorAll('[role="menuitem"]')].filter(visible);
    const save=items.filter(item=>['另存为','Save as'].includes(item.innerText.trim()) &&
      item.getAttribute('aria-disabled')!=='true' && !item.hasAttribute('data-disabled'));
    if (save.length!==1 || !items.some(item=>['打开所在文件夹','Reveal in folder'].includes(item.innerText.trim()))) return null;
    const point = pointFor(save[0]);
    return point && { ...point, source: 'artifact-menu', button: 'left' };
  }
  if (action === 'close') {
    if (tab.disabled) return null;
    tab.click();
  }
  return {label:tab.getAttribute('aria-label'),markerMatched:true,clicked:false,
    ...(action==='close' ? {closed:true} : {})};
}

async function clickPreviewControl({ client, signal }, { x, y, button }) {
  const params = { x, y, button, clickCount: 1 };
  await client.send('Input.dispatchMouseEvent', { ...params, type: 'mousePressed' }, { signal });
  await client.send('Input.dispatchMouseEvent', { ...params, type: 'mouseReleased' }, { signal });
}

async function readFixtureFile(file, parent) {
  try {
    const actual = await realpath(file);
    const owned = path.join(await realpath(parent), path.basename(file));
    if (path.relative(owned, actual)) return null;
    const info = await lstat(actual);
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    return readFile(actual);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function correlateTools(messages, turn, { inputFile, outputFile, marker, directory }) {
  const own = messages.filter(message => message.info?.sessionID === turn.sessionId);
  const user = own.find(message => message.info.role === 'user' && message.info.id === turn.messageID);
  const parts = own.filter(message => message.info.role === 'assistant' && message.info.parentID === turn.messageID)
    .flatMap(message => (message.parts ?? []).map(part => ({ part, owner: message.info.id })));
  const partPaths = (user?.parts ?? []).flatMap(part =>
    part.type === 'text' ? [String(part.text ?? '')] : part.type === 'file' ? [String(part.filename ?? part.url ?? '')] : []);
  const expectedLeaf = path.basename(inputFile).toLowerCase();
  const userHasAttachment = partPaths.some(value => /(?<![a-z0-9_.-])attachment-fixture\.txt(?![a-z0-9_.-])/i.test(value));
  const read = parts.find(({ part }) => part.tool === 'read' && part.state?.status === 'completed' && part.callID &&
    typeof part.state.input?.filePath === 'string' &&
    path.basename(part.state.input.filePath.replaceAll('\\', '/')).toLowerCase() === expectedLeaf &&
    String(part.state.output).includes(marker));
  const write = parts.find(({ part }) => part.tool === 'write' && part.state?.status === 'completed' && part.callID &&
    typeof part.state.input?.filePath === 'string' && !path.relative(path.resolve(directory, part.state.input.filePath), outputFile));
  const delivered = parts.find(({ part }) => part.callID && registeredFile(part, outputFile, directory));
  return { userHasAttachment, readCallId: read?.part.callID, writeCallId: write?.part.callID,
    deliveryCallId: delivered?.part.callID, deliveryOwner: delivered?.owner,
    artifactKey: delivered && registeredFile(delivered.part, outputFile, directory)?.key };
}

async function nativeSave(action, { config, signal, job, destination }) {
  const port = Number(new URL(config.cdpUrl).port);
  if (!Number.isSafeInteger(port) || port <= 0) throw Error('本机 CDP 调试端口无效');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', saveScript,
    '-Action', action, '-DebugPort', String(port), '-ClientRoot', config.clientRoot,
    '-CaseDirectory', job.folder, '-Destination', destination];
  try {
    const { stdout } = await exec('powershell.exe', args, { timeout: 15000, signal, windowsHide: true, maxBuffer: 16000 });
    return stdout.trim() === (action === 'Probe' ? 'ready' : 'invoked');
  } catch (error) {
    signal.throwIfAborted();
    throw Error(cleanText(String(error.stderr || error.message).trim().split(/\r?\n/)[0]));
  }
}

async function inspectDelivery(ctx, observed, files, turn) {
  const { job, row, ws, signal, readEngine, save, config } = ctx;
  const special = row.special;
  const { inputFile, outputFile, marker, downloadDirectory, destination } = files;
  const engineRoute = '/session/' + encodeURIComponent(turn.sessionId);
  const [session, messages] = await Promise.all([readEngine(engineRoute, signal), readEngine(engineRoute + '/message', signal)]);
  const actualDirectory = await realpath(session.directory);
  const workspace = await realpath(job.workspace);
  const directoryRelative = path.relative(workspace, actualDirectory);
  if (path.isAbsolute(directoryRelative) || directoryRelative.split(path.sep)[0] === '..') {
    throw Error('首轮引擎会话目录不属于本题测试工作区');
  }
  const evidence = correlateTools(messages, turn, { inputFile, outputFile, marker, directory: actualDirectory });
  observed.first = { sessionId: turn.sessionId, userMessageId: turn.messageID, ...evidence };
  const delivered = await readFixtureFile(outputFile, job.output_dir);
  observed.first.sourceSha256 = delivered ? sha256(delivered) : null;
  observed.first.markerInSource = Boolean(delivered?.toString('utf8').includes(marker));
  const hasRead = evidence.userHasAttachment && evidence.readCallId;
  const hasDelivery = evidence.writeCallId && evidence.deliveryCallId && observed.first.markerInSource;
  mark(special, 0, hasRead ? 'passed' : 'failed');
  mark(special, 1, hasDelivery ? 'passed' : 'failed');
  if (delivered) special.artifacts.push(path.relative(job.folder, outputFile));
  await save();
  if (!hasDelivery) return;

  const route = '#/workspace/' + encodeURIComponent(ws.id) + '/session/' + encodeURIComponent(turn.sessionId);
  const opened = await poll(signal, 18000, () => evaluateFn(ctx, clickReceiptCard, route, evidence.deliveryOwner, turn.messageID));
  observed.preview = opened ? await poll(signal, 18000, () => readFilePreview(ctx, route, marker)) : null;
  mark(special, 2, observed.preview ? 'passed' : 'unverified', observed.preview ? undefined : '未观察到匹配原助手的交付卡和工作台正文');
  if (!observed.preview) return;
  await save();

  try {
    if (process.platform !== 'win32') {
      const detail='系统保存对话框的自动化入口目前只提供 Windows 实现';
      special.missing.push(detail);
      mark(special, 3, 'unverified', detail);
      return;
    }
    if (!await nativeSave('Probe', { config, signal, job, destination }).catch(error => {
      special.missing.push(error.message);
      mark(special, 3, 'unverified', error.message);
      return false;
    })) return;
    let control = await evaluateFn(ctx, previewControl, route, filename, marker, 'download');
    if (control?.source === 'artifact-tab') {
      await clickPreviewControl(ctx, control);
      control = await poll(signal, 3500, () => evaluateFn(ctx, previewControl, route, filename, marker, 'save-from-menu'));
    }
    if (!control) {
      mark(special, 3, 'failed', '已预览本题产物，找不到唯一可点击的另存为入口');
      return;
    }

    observed.download = { control: control.source, destination: path.relative(job.folder, destination) };
    await clickPreviewControl(ctx, control);
    observed.download.clickedAt = Date.now();
    let invoked;
    try { invoked = await nativeSave('Save', { config, signal, job, destination }); }
    catch (error) { observed.download.error = error.message; }
    const bytes = invoked && await poll(signal, 12000, () => readFixtureFile(destination, downloadDirectory));
    observed.download.sha256 = bytes ? sha256(bytes) : null;
    observed.download.finishedAt = Date.now();
    if (bytes) special.artifacts.push(path.relative(job.folder, destination));
    mark(special, 3, bytes && observed.download.sha256 === observed.first.sourceSha256 ? 'passed' : 'failed',
      observed.download.error ?? (bytes ? undefined : '保存后未观察到隔离下载文件'));
  } finally {
    if (!signal.aborted) {
      try {
        const closed = await evaluateFn(ctx, previewControl, route, filename, marker, 'close');
        observed.preview.closed = closed?.closed === true;
      } catch (closeError) {
        observed.preview.closeError = errorDetail(closeError);
      }
    }
    await save();
  }
}

export async function verifyDesktopDelivery(ctx, observed, files, turn) {
  const campaign = ctx.campaignSignal ?? ctx.signal;
  campaign.throwIfAborted();
  observed.first = { sessionId: turn.sessionId, userMessageId: turn.messageID };
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(90000)]);
  try {
    await inspectDelivery({ ...ctx, signal }, observed, files, turn);
  } catch (error) {
    campaign.throwIfAborted();
    observed.deliveryVerificationError = errorDetail(error);
    ctx.row.special.missing.push('交付核验中断：' + observed.deliveryVerificationError.message);
    await ctx.save();
  }
}

function observeFollowUp(turn, observed, checks, marker) {
  const followUp = {
    sessionId: turn.sessionId, userMessageId: turn.messageID, assistantId: turn.assistant_message_id,
    markerMatched: typeof turn.text === 'string' && turn.text.includes(marker) &&
      typeof turn.visible_text === 'string' && turn.visible_text.includes(marker),
    startedAfterDownload: Number.isFinite(observed.download?.finishedAt) && turn.started_at >= observed.download.finishedAt,
  };
  observed.followUp = followUp;
  const download = checks.find(check => check.label === fileDeliveryLabels[3]);
  const continuation = checks.find(check => check.label === fileDeliveryLabels[4]);
  const sameSession = followUp.sessionId === observed.first?.sessionId &&
    /^msg_[\w-]+$/.test(followUp.userMessageId ?? '') &&
    followUp.userMessageId !== observed.first?.userMessageId &&
    /^msg_[\w-]+$/.test(followUp.assistantId ?? '');
  if (!sameSession || (typeof turn.text === 'string' && !turn.text.includes(marker)) ||
      (typeof turn.visible_text === 'string' && !turn.visible_text.includes(marker))) {
    Object.assign(continuation, { status: 'failed', detail: '续问的会话、消息或回复与本题首轮不符' });
    return;
  }
  if (!followUp.markerMatched) {
    Object.assign(continuation, { status: 'unverified', detail: '已确认同会话续问，尚未取得完整正文供验收' });
    return;
  }
  if (download?.status !== 'passed') {
    Object.assign(continuation, { status: 'unverified', detail: '已观察到续问，但之前的下载尚未通过' });
    return;
  }
  delete continuation.detail;
  continuation.status = followUp.startedAfterDownload ? 'passed' : 'failed';
}

export async function completeRecoveredFileDesktop(job, row) {
  if (!['FILE-DESKTOP-E2E', 'FLOW-SESSION-E2E'].includes(job.case_id) ||
      row.case_id !== job.case_id || row.run_id !== job.run_id || row.turns?.length !== 2) return false;
  const [first, last] = row.turns;
  const recovery = row.flow_recovery;
  const evidence = recovery?.evidence;
  if (first.status !== 'completed' || first.index !== 1 || last.status !== 'completed' || last.index !== 2 ||
      !/^ses_[\w-]+$/.test(last.sessionId ?? '') || first.sessionId !== last.sessionId ||
      !/^msg_[\w-]+$/.test(first.messageID ?? '') || first.messageID === last.messageID ||
      recovery?.status !== 'completed' || recovery.turnIndex !== last.index || !Number.isFinite(recovery.confirmed_at) ||
      evidence?.workspaceId !== row.workspaceId || evidence?.sessionId !== last.sessionId ||
      evidence?.messageID !== last.messageID || evidence?.assistant_id !== last.assistant_message_id ||
      evidence?.http_status !== 204 || !evidence?.request_id || evidence.request_id !== last.submit_request_id ||
      evidence.finish !== 'stop' || last.desktop_submit_state !== 'settled' ||
      last.desktop_reply_readback?.status !== 'confirmed' || !last.desktop_reply_readback.late_confirmed ||
      last.desktop_reply_readback.assistant_id !== last.assistant_message_id) return false;

  const currentChecks = row.special?.checks;
  if (!Array.isArray(currentChecks) || !Array.isArray(row.special.artifacts)) return false;
  const continuations = currentChecks.filter(check => check?.label === fileDeliveryLabels[4]);
  const downloads = currentChecks.filter(check => check?.label === fileDeliveryLabels[3]);
  if (continuations.length !== 1 || downloads.length !== 1 || path.relative(path.join(job.workspace, 'inputs'), job.input_dir)) return false;
  const [continuation] = continuations;
  const [download] = downloads;

  const receiptPath = path.join(job.folder, receiptName);
  const receipt = await readFixtureFile(receiptPath, job.folder);
  if (!receipt) return false;
  let observed;
  try { observed = JSON.parse(receipt); }
  catch { return false; }
  if (!Array.isArray(observed?.checks) || observed.checks.length !== fileDeliveryLabels.length ||
      !fileDeliveryLabels.every((label, i) => observed.checks[i]?.label === label)) return false;
  const originalContinuation = observed.checks[4];
  if (observed.caseId !== job.case_id || observed.runId !== job.run_id ||
      observed.first?.sessionId !== first.sessionId || observed.first?.userMessageId !== first.messageID ||
      observed.input?.filename !== fixtureFilename || observed.checks[3].status !== download.status) return false;

  const input = await readFixtureFile(path.join(job.input_dir, fixtureFilename), job.input_dir);
  if (!input || sha256(input) !== observed.input.sha256) return false;
  const contents = input.toString('utf8');
  const marker = contents.slice(0, -1);
  if (!contents.endsWith('\n') || marker.length !== 16 || !/^FILE-QA-[0-9A-F]{8}$/.test(marker)) return false;

  observeFollowUp(last, observed, observed.checks, marker);
  observed.followUp.lateConfirmedAt = recovery.confirmed_at;
  await saveJson(receiptPath, observed);
  delete continuation.detail;
  Object.assign(continuation, originalContinuation);
  if (/^turns\/[0-9]+-engine\.json$/.test(last.engine_receipt ?? '') && !row.special.artifacts.includes(last.engine_receipt)) {
    row.special.artifacts.push(last.engine_receipt);
  }
  return true;
}

export async function runRecoveryFileDesktop(job, row, { config, signal, save, getDesktop, onCheckpoint }) {
  const special = row.special = {
    scope: '已登录的隔离桌面工作区，UI 首发与续问，真实模型工具、产物预览与 Windows 原生保存',
    checks: fileDeliveryLabels.map(label => ({ label, status: 'unverified' })), artifacts: [], missing: [],
  };
  const observed = { caseId: job.case_id, runId: job.run_id };
  const marker = 'FILE-QA-' + randomUUID().slice(0, 8).toUpperCase();
  const inputFile = path.join(job.input_dir, fixtureFilename);
  const outputFile = path.join(job.output_dir, filename);
  const downloadDirectory = path.join(job.folder, 'downloads');
  const destination = path.join(downloadDirectory, 'downloaded-receipt.md');
  await mkdir(downloadDirectory);
  await writeFile(inputFile, marker + '\n', { flag: 'wx' });
  observed.input = { filename: path.basename(inputFile), sha256: sha256(marker + '\n') };
  // Keep the marker out of both prompts so matching tool output proves actual fixture access.
  job.prompts = [
    '读取这一轮通过草稿上传的附件 attachment-fixture.txt，读取原文中的校验值。必须使用 read 读取会话附件，使用 write 把校验值原样保存为 ' +
      outputFile + '，使用 result_file 登记同一个文件，再在正文中只回复“已交付”。',
    '请根据本会话上一轮附件与交付记录，原样返回校验值。不要新建会话，不要生成新产物。',
  ];
  row.prompts = job.prompts;
  job.attachments = [inputFile];
  job.inputs.push({ path: inputFile, source: 'generated', sha256: observed.input.sha256 });
  await saveJson(path.join(job.folder, 'job.json'), job);
  const files = { inputFile, outputFile, marker, downloadDirectory, destination };
  try {
    const desktop = await getDesktop();
    await desktop.run(job, row, { signal, save, exercise: ctx => exerciseDesktopJob({
      ...ctx,
      onCheckpoint,
      afterTurn: async (turn, index) => {
        if (index === 0) await verifyDesktopDelivery({ ...ctx, config }, observed, files, turn);
        else {
          observeFollowUp(turn, observed, special.checks, marker);
          await save();
        }
      },
    }) });
  } catch (error) {
    observed.error = { message: cleanText(error.message), blocked: Boolean(error.blocked) };
    if (!error.blocked && !signal.aborted && !observed.first && row.turns[0]?.submitted_at) {
      mark(special, 0, 'unverified', '已触发发送，缺少可核验本轮附件读取结果的引擎收据');
    }
    throw error;
  } finally {
    for (const turn of row.turns) {
      if (turn.engine_receipt && !special.artifacts.includes(turn.engine_receipt)) special.artifacts.push(turn.engine_receipt);
    }
    const summary = { ...observed, checks: special.checks, missing: special.missing };
    await saveJson(path.join(job.folder, receiptName), summary);
    special.artifacts.push(receiptName);
    await save();
  }
}

export { correlateTools };
