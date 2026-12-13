import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readWorkerFailure } from '../src/worker-failure.mjs';

const requestId = '01M9M527TT0WSWKAD8N5JVM06D';
const sessionId = 'ses_test';
const messageID = 'msg_test';
const workerPid = 10368;

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-worker-fail-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const userDataDir = await realpath(dir);
  const root = path.join(userDataDir, 'mobilework-dev-data', 'home', 'cmcc', '.mobilework_dev');
  const users = path.join(root, 'users');
  const logs = path.join(users, 'qa', 'engine-logs');
  const workers = path.join(logs, 'development', 'cli', 'sdk');
  const backend = path.join(logs, 'production', 'server', 'sdk');
  await mkdir(workers, {recursive:true});
  await mkdir(backend, {recursive:true});
  const product = {
    desktopRuntime:{pid:201, userDataDir},
    traceFiles:[path.join(root, 'telemetry', 'engine-trace-registry.ndjson')],
  };
  const submitted = Date.now() - 30_000;
  const turn = {
    sessionId, messageID, submitted_at:submitted, submission_http_started_at:submitted + 100,
    submission_http_status:204, ended_at:submitted + 20_000,
  };
  const prompt = (message, ms, overrides = {}) => ({
    schema:'mobile-coder.log.v1', timestamp:new Date(submitted + ms).toISOString(),
    service:'session.worker-runner', message, level:message === 'request ended' ? 'ERROR' : 'INFO',
    attributes:{
      sessionID:sessionId, targetSessionID:sessionId, correlationID:requestId, requestID:requestId,
      kind:'prompt', workerPid, process_role:'session-worker', ...overrides,
    },
  });
  const prepared = prompt('request preparing', 800);
  const started = prompt('request started', 1000, {messageID});
  const failed = prompt('request ended', 9000, {error_code:'EPERM'});
  const writeWorker = async (...entries) => writeFile(path.join(workers, 'worker--test.ndjson'),
    entries.map(item => JSON.stringify(item) + '\n').join(''));
  return {users, workers, backend, input:{accountId:'qa', product, turn}, prompt, prepared, started, failed, writeWorker};
}

test('accepted prompt with a terminal worker error matches the original user message and omits raw diagnostics', async t => {
  const {input, prepared, started, failed, writeWorker, backend} = await fixture(t);
  await writeWorker(prepared, started, failed);
  const manager = {
    ...failed, service:'session.manager', message:'worker reported error',
    attributes:{sessionID:sessionId, process_role:'backend', correlationID:requestId,
      error:"EPERM: operation not permitted, rename 'private.tmp' -> 'C:\\private\\storage\\session\\project\\ses_test.json'"},
  };
  const file = path.join(backend, 'backend--test.ndjson');
  await writeFile(file, JSON.stringify(manager) + '\n');
  const expected = {
    source:'session.worker-runner', code:'EPERM', requestId, workerPid,
    startedAt:Date.parse(started.timestamp), endedAt:Date.parse(failed.timestamp),
  };
  assert.deepEqual(await readWorkerFailure(input), {...expected, operation:'session-storage-rename'});
  manager.attributes.correlationID = 'different';
  await writeFile(file, JSON.stringify(manager) + '\n');
  assert.deepEqual(await readWorkerFailure(input), expected);
  failed.attributes.error_code = 'Bearer private-value';
  await writeWorker(started, failed);
  assert.deepEqual(await readWorkerFailure(input), {...expected, code:'WORKER_REQUEST_FAILED'});
});

test('no attribution across messages, session workers, request IDs, prompt kinds or terminal states', async t => {
  const {input, started, failed, prompt, writeWorker} = await fixture(t);
  for (const conflict of [
    {requestID:'other'}, {correlationID:'other'}, {workerPid:999},
    {sessionID:'ses_other'}, {targetSessionID:'ses_other'}, {kind:'abort'},
    {messageID:'msg_other'}, {process_role:'backend'},
  ]) {
    await writeWorker(started, prompt('request ended', 5000, conflict));
    assert.equal(await readWorkerFailure(input), null);
  }
  await writeWorker(prompt('request started', 1000, {messageID:'msg_other'}), failed);
  assert.equal(await readWorkerFailure(input), null);
  await writeWorker(started, {...failed, level:'INFO'});
  assert.equal(await readWorkerFailure(input), null);
  await writeWorker(started, failed, prompt('request started', 10_000, {messageID, requestID:'retry'}));
  assert.equal(await readWorkerFailure(input), null);
});

test('unaccepted, stale, out-of-order and ambiguous prompt attempts remain unconfirmed', async t => {
  const {input, started, failed, prompt, writeWorker} = await fixture(t);
  await writeWorker(started, failed);
  for (const changes of [
    {submission_http_status:null}, {submission_correlation:'ambiguous-http'},
    {submission_receipt_mismatch:true}, {desktop_submit_state:'not-submitted'},
    {ended_at:Date.parse(failed.timestamp) - 1}, {submitted_at:Date.parse(started.timestamp) + 1},
  ]) {
    assert.equal(await readWorkerFailure({...input, turn:{...input.turn, ...changes}}), null);
  }
  assert.equal(await readWorkerFailure({...input, after:Date.parse(failed.timestamp) + 1}), null);
  await writeWorker(started, prompt('request ended', 500));
  assert.equal(await readWorkerFailure(input), null);
  await writeWorker(failed);
  assert.equal(await readWorkerFailure(input), null);
});

test('late reconciliation can extend the timeout but never observe future events or change the original turn', async t => {
  const {input, started, failed, prompt, writeWorker} = await fixture(t);
  const endedAt = Date.parse(failed.timestamp);
  input.turn.ended_at = endedAt - 1000;
  await writeWorker(started, failed);
  assert.equal(await readWorkerFailure(input), null);
  assert.equal(await readWorkerFailure({...input, through:endedAt - 1}), null);
  assert.equal((await readWorkerFailure({...input, through:endedAt})).endedAt, endedAt);
  assert.equal(input.turn.ended_at, endedAt - 1000);
  assert.equal(await readWorkerFailure({...input, after:endedAt, through:endedAt + 1}), null);
  await writeWorker(started, prompt('request ended', 180_000));
  assert.equal(await readWorkerFailure({...input, through:Date.now() + 200_000}), null);
});

test('the expanded observation window excludes an old failure after the same message was retried', async t => {
  const {input, started, failed, prompt, writeWorker} = await fixture(t);
  const retry = '01M9M527TT0WSWKAD8N5JVM06E';
  const ids = {requestID:retry, correlationID:retry, workerPid:10999};
  const retryStart = prompt('request started', 22_000, {...ids, messageID});
  const retryEnd = prompt('request ended', 23_000, ids);
  await writeWorker(started, failed, retryStart, retryEnd);
  const through = Date.parse(retryEnd.timestamp);
  assert.equal((await readWorkerFailure(input)).requestId, requestId);
  assert.equal(await readWorkerFailure({...input, through}), null);
  const current = await readWorkerFailure({...input, after:Date.parse(retryStart.timestamp), through});
  assert.equal(current.requestId, retry);
});

test('request collisions and split worker files remain ambiguous while unrelated requests are ignored', async t => {
  const {input, started, failed, workers, prompt, writeWorker} = await fixture(t);
  const file = path.join(workers, 'worker--other.ndjson');
  await writeWorker(started);
  await writeFile(file, JSON.stringify(failed) + '\n');
  assert.equal(await readWorkerFailure(input), null);
  await writeWorker(started, failed);
  const other = prompt('request started', 1200, {messageID:'msg_other', workerPid:5000});
  await writeFile(file, JSON.stringify(other) + '\n');
  assert.equal(await readWorkerFailure(input), null);
  other.attributes.requestID = '01M9M527TT0WSWKAD8N5JVM06F';
  await writeFile(file, JSON.stringify(other) + '\n');
  assert.equal(await readWorkerFailure(input), null);
  other.attributes.correlationID = other.attributes.requestID;
  await writeFile(file, JSON.stringify(other) + '\n');
  assert.equal((await readWorkerFailure(input)).requestId, requestId);
});

test('an unverified desktop, an account symlink or a different account cannot supply evidence', async t => {
  const {input, started, failed, users, writeWorker} = await fixture(t);
  await writeWorker(started, failed);
  assert.equal(await readWorkerFailure({...input, product:{traceFiles:input.product.traceFiles}}), null);
  const wrong = {...input.product, desktopRuntime:{pid:5, userDataDir:path.join(users, 'qa')}};
  assert.equal(await readWorkerFailure({...input, product:wrong}), null);
  assert.equal(await readWorkerFailure({...input, accountId:'other'}), null);
  assert.equal(await readWorkerFailure({...input, accountId:'../users/qa'}), null);
  await symlink(path.join(users, 'qa'), path.join(users, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await readWorkerFailure({...input, accountId:'alias'}), null);
});

test('truncated or unflushed records never settle a turn and cancellation propagates', async t => {
  const {input, workers, started, failed} = await fixture(t);
  const file = path.join(workers, 'worker--test.ndjson');
  await writeFile(file, JSON.stringify(started) + '\n' + JSON.stringify(failed));
  assert.equal(await readWorkerFailure(input), null);
  await writeFile(file, JSON.stringify(started) + '\n' + 'x'.repeat(524288) + '\n' + JSON.stringify(failed) + '\n');
  assert.equal(await readWorkerFailure(input), null);
  await assert.rejects(readWorkerFailure({...input, signal:AbortSignal.abort()}), {name:'AbortError'});
});
