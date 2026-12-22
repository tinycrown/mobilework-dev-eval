import { open, opendir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:os';
import path from 'node:path';

// Anchor the account in the inspected desktop profile. Never discover accounts by
// scanning users/, and never follow another account's directory junction.
export function logRoot(product, accountId) {
  const runtime = product?.desktopRuntime;
  if (!Number.isSafeInteger(runtime?.pid) || runtime.pid <= 0 || !path.isAbsolute(runtime.userDataDir ?? '')) return null;
  if (typeof accountId !== 'string' || !/^[\w-]{1,128}$/.test(accountId)) return null;
  const files = product.traceFiles?.filter(file => path.basename(file) === 'engine-trace-registry.ndjson');
  if (files?.length !== 1 || !path.isAbsolute(files[0])) return null;
  const telemetry = path.dirname(files[0]);
  const root = path.dirname(telemetry);
  const home = path.join(runtime.userDataDir, 'mobilework-dev-data', 'home');
  const relative = path.relative(home, root);
  if (path.basename(telemetry) !== 'telemetry' || !relative || path.isAbsolute(relative) || relative.startsWith('..')) return null;
  return path.join(root, 'users', accountId, 'engine-logs');
}

// Only the structured SDK streams are eligible. Workers can predate a turn, so
// use modification time instead of the process creation time in the filename.
export async function recentLogs(directory, prefix, since, signal) {
  if (path.relative(directory, await realpath(directory))) return [];
  const candidates = [];
  let count = 0;
  for await (const entry of await opendir(directory)) {
    signal?.throwIfAborted();
    if (++count > 1024) return [];
    if (!entry.isFile() || !entry.name.startsWith(prefix + '--') || !entry.name.endsWith('.ndjson')) continue;
    const file = path.join(directory, entry.name);
    const info = await stat(file);
    if (info.mtimeMs >= since && info.size) candidates.push({file, at:info.mtimeMs});
  }
  return candidates.sort((a,b) => b.at-a.at);
}

async function matchingLines(file, maxBytes, sessionId, start, end, signal, requireComplete=false) {
  signal?.throwIfAborted();
  if (path.relative(file, await realpath(file))) return requireComplete ? null : [];
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) return requireComplete ? null : [];
    const {size} = info;
    const offset = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - offset);
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, offset);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (requireComplete && (bytesRead!==buffer.length || lines.at(-1))) return null;
    if (offset) lines.shift();
    if (requireComplete && offset) {
      let first;
      try { first=Date.parse(JSON.parse(lines[0]).timestamp); } catch { return null; }
      if (!(first<start)) return null;
    }
    lines.pop(); // An unterminated line may still be in flight.
    const records = [];
    for (const line of lines) {
      if (!line.includes(sessionId)) continue;
      let item;
      try { item = JSON.parse(line); } catch { if (requireComplete) return null; continue; }
      const at = Date.parse(item?.timestamp);
      if (item?.schema === 'mobile-coder.log.v1' && item.attributes?.sessionID === sessionId &&
          at >= start && at <= end) records.push({ ...item, at });
    }
    return records;
  } finally {
    await handle.close();
  }
}

// A backend waiting-stage cancellation has no worker "request started".
// Only correlate a unique preparation inside the original HTTP transaction.
export function matchWaitingCancellation(streams, sessionId, receipt, stopAt) {
  const records=streams.flat().filter(e=>e.attributes.sessionID===sessionId &&
    e.attributes.process_role==='backend' && e.at>=Math.floor(receipt.started_at));
  const bridge=records.filter(e=>e.service==='session.multi-process-bridge');
  const starts=bridge.filter(e=>e.message==='prompt preparation started');
  const ends=bridge.filter(e=>e.message==='prompt ended');
  const [start]=starts, [end]=ends;
  if (starts.length!==1 || ends.length!==1 || !(start.at<=Math.ceil(receipt.response_at)) ||
      !/^[0-9A-Z]{26}$/.test(start.attributes.requestID??'') ||
      end.attributes.requestID!==start.attributes.requestID || end.attributes.stage!=='waiting' ||
      end.attributes.category!=='cancelled' || end.attributes.error_name!=='AbortError' ||
      !(end.at>=Math.floor(stopAt) && stopAt>=receipt.response_at) ||
      bridge.some(e=>['prompt sent','prompt completed'].includes(e.message)) ||
      records.some(e=>e.at>=end.at && e.service==='session.manager' &&
        ['worker start','worker spawn','worker start failed, retrying'].includes(e.message))) return null;
  const cancels=bridge.filter(e=>e.message==='cancel started');
  const [cancel]=cancels;
  if (cancels.length!==1 || cancel.at<Math.floor(stopAt) ||
      !Number.isSafeInteger(cancel.attributes.workerPid) || cancel.attributes.workerPid<=0 ||
      !cancel.attributes.requestID || cancel.attributes.count!==0) return null;
  const {workerPid,requestID}=cancel.attributes;
  const finished=bridge.find(e=>e.message==='cancel ended' && e.attributes.requestID===requestID &&
    e.attributes.workerPid===workerPid && e.at>=cancel.at);
  if (!finished) return null;
  const failed=bridge.some(e=>e.message==='cancel confirmation failed' && e.attributes.requestID===requestID);
  const recycle=bridge.find(e=>e.message==='worker recycled' && e.attributes.workerPid===workerPid && e.at>=finished.at);
  const exited=records.find(e=>e.service==='session.manager' && e.message==='worker exited unexpectedly' &&
    e.attributes.pid===workerPid && e.at>=cancel.at);
  if (failed && (!recycle || !exited)) return null;
  const sequence=[start,end,cancel,finished,...(failed?[recycle,exited]:[])];
  if (!streams.some(stream=>sequence.every(e=>stream.includes(e)))) return null;
  return {requestId:start.attributes.requestID,workerPid,endedAt:end.at,
    workerState:failed?'recycled-and-exited':'cancel-confirmed',workerEndedAt:failed?exited.at:finished.at};
}

export async function readWaitingCancellation({product,accountId,turn,receipt,stopAt,signal}) {
  const root=logRoot(product,accountId);
  if (!root || !/^ses_[\w-]+$/.test(turn.sessionId??'')) return null;
  const since=Math.floor(receipt.started_at);
  const files=await recentLogs(path.join(root,'production','server','sdk'),'backend',since,signal);
  if (!files.length || files.length>3) return null;
  const streams=[];
  for (const {file} of files) {
    const records=await matchingLines(file,4*1024*1024,turn.sessionId,since,Date.now(),signal,true);
    if (!records) return null;
    streams.push(records);
  }
  signal?.throwIfAborted();
  return matchWaitingCancellation(streams,turn.sessionId,receipt,stopAt);
}

function failedPrompt(streams, turn) {
  // Request-ended has no messageID. Match the original prompt by its start,
  // then require exactly one terminal from the same process and request.
  const prompts = streams.flat().filter(({service, message, attributes:a}) =>
    service === 'session.worker-runner' && a.process_role === 'session-worker' &&
    (message === 'request started' || message === 'request ended') &&
    a.kind === 'prompt' && a.targetSessionID === turn.sessionId);
  const starts = prompts.filter(item => item.message === 'request started' &&
    item.attributes.messageID === turn.messageID);
  if (starts.length !== 1) return null;
  const {requestID:requestId, workerPid} = starts[0].attributes;
  if (typeof requestId !== 'string' || !/^[0-9A-Z]{26}$/.test(requestId) ||
      !Number.isSafeInteger(workerPid) || workerPid <= 0) return null;
  // File names include the worker instance. Never splice a start and end across
  // files (even if the PID was reused), or accept a colliding request ID.
  const attempt = prompts.filter(({attributes:a}) => a.requestID === requestId || a.correlationID === requestId);
  const [started, ended] = attempt;
  if (attempt.length !== 2 || started !== starts[0] || ended.message !== 'request ended' ||
      ended.level !== 'ERROR' || ended.at < started.at ||
      !streams.some(stream => stream.includes(started) && stream.includes(ended)) ||
      (ended.attributes.messageID && ended.attributes.messageID !== turn.messageID) ||
      attempt.some(({attributes:a}) => a.requestID !== requestId || a.correlationID !== requestId ||
        a.workerPid !== workerPid)) return null;
  // The logger's error text can contain local paths or private prompt data.
  const name = ended.attributes.error_code;
  const code = typeof name === 'string' && Object.hasOwn(constants.errno, name) ? name : 'WORKER_REQUEST_FAILED';
  return { source:'session.worker-runner', code, requestId, workerPid, startedAt:started.at, endedAt:ended.at };
}

async function inspectManager(root, failure, sessionId, end, signal) {
  const folder = path.join(root, 'production', 'server', 'sdk');
  const files = await recentLogs(folder, 'backend', failure.startedAt, signal);
  for (const {file} of files.slice(0, 2)) {
    const lines = await matchingLines(file, 2*1024*1024, sessionId, failure.startedAt, end, signal);
    const manager = lines.find(item => item.service === 'session.manager' && item.message === 'worker reported error' &&
      item.level === 'ERROR' && item.attributes.process_role === 'backend' && item.attributes.correlationID === failure.requestId);
    const error = manager?.attributes.error;
    if (typeof error !== 'string' || !error.includes('rename ')) continue;
    const destination = error.replaceAll('\\','/').split(".tmp' -> '")[1];
    if (destination?.includes('/storage/session/') && destination.endsWith('/' + sessionId + ".json'")) {
      return 'session-storage-rename';
    }
  }
}

// Call only after verifying the current window, workspace and accepted user
// message. Missing or ambiguous logs leave the normal observation path intact.
// Late reconciliation can extend observation past the original timeout without
// changing turn.ended_at. Both bounds are inclusive Unix milliseconds.
export async function readWorkerFailure({product, accountId, turn, signal, after, through}) {
  signal?.throwIfAborted();
  if (turn?.submission_http_status !== 204 || turn.submission_correlation === 'ambiguous-http' ||
      turn.submission_receipt_mismatch || turn.desktop_submit_state === 'not-submitted' ||
      !/^ses_[\w-]+$/.test(turn.sessionId) || !/^msg_[\w-]+$/.test(turn.messageID)) return null;
  const start = Math.max(turn.submitted_at, Math.floor(turn.submission_http_started_at ?? 0), after ?? 0);
  const end = Math.min(Date.now(), through ?? turn.ended_at ?? Infinity);
  if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(end) || start > end) return null;
  try {
    const root = logRoot(product, accountId);
    if (!root) return null;
    const files = await recentLogs(path.join(root, 'development', 'cli', 'sdk'), 'worker', start, signal);
    if (!files.length || files.length > 8) return null;
    const streams = [];
    for (const {file} of files) {
      streams.push(await matchingLines(file, 512*1024, turn.sessionId, start, end, signal));
    }
    const failure = failedPrompt(streams, turn);
    if (!failure) return null;
    const operation = await inspectManager(root, failure, turn.sessionId, end, signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (operation) failure.operation = operation;
    return failure;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
