import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { observeEngine } from '../src/dev-observation.mjs';
import { advanceRetryRecovery } from '../src/dev-turn.mjs';
import { summarizeRunModelEfficiencyFromDisk } from '../src/model-efficiency.mjs';
import { compareRuns, renderPerfAndCompareMarkdown } from '../src/perf-compare.mjs';

async function tmp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-efficiency-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a real observeEngine receipt survives retry and counts only distinct steps and tools', async t => {
  const dir = await tmp(t);
  const folder = path.join(dir, 'cases', 'OPS-C03');
  await mkdir(path.join(folder, 'turns'), { recursive: true });
  const turn = { index: 1, sessionId: 'ses_xyz', messageID: 'msg_a', prompt: '检查文件' };
  const row = { case_id: 'OPS-C03', turns: [turn] };
  const user = (id, created) => ({
    info: { id, role: 'user', sessionID: turn.sessionId, time: { created } },
    parts: [{ type: 'text', text: turn.prompt }],
  });
  const assistant = (id, parentID, completed, tokens, callID, error) => ({
    info: { id, role: 'assistant', sessionID: turn.sessionId, parentID, time: { completed }, tokens,
      finish: error ? 'error' : 'tool-calls', error },
    parts: [{ type: 'tool', id: 'prt_' + callID, callID, tool: 'read', state: { status: 'completed' } }],
  });
  const failure = assistant('msg_2', 'msg_a', 5000, { input: 480, output: 20 }, 'c2',
    { name: 'APIError', data: { isRetryable: true, metadata: { code: 'ECONNRESET' } } });
  const messages = [user('msg_a', 1000),
    assistant('msg_1', 'msg_a', 4000, { input: 200, cache: { read: 350 }, output: 50 }, 'c1'),
    failure, user('msg_b', 6000)];
  const save = async () => {};
  await observeEngine(messages, turn, save, folder);
  assert.equal(advanceRetryRecovery(turn, messages, failure, 15000, 7000), 'tracking');
  await observeEngine([...messages, assistant('msg_3', 'msg_b', 9100, { input: 250, output: 25 }, 'c3')], turn, save, folder);
  assert.equal(turn.retry_recovery.first_engine_receipt, 'turns/01-engine.json');
  assert.equal(turn.engine_receipt, 'turns/01-recovery-engine.json');
  const original = structuredClone(row);
  const { overall, byCase } = await summarizeRunModelEfficiencyFromDisk([row], dir);
  assert.deepEqual(original, row);
  assert.deepEqual(overall, byCase['OPS-C03']);
  assert.equal(overall.steps, 3);
  assert.equal(overall.failedRetrySteps, 2);
  assert.equal(overall.totalTokens, 1375);
  assert.equal(overall.tools.modelInitiated, 3);
  assert.equal(overall.unresolvedRetryReceipts, 0);
  turn.steps.push({ id: 'msg_1', tokens: { input: 600 } });
  turn.tools.push({ name: 'read', callId: 'c1' });
  const duplicate = (await summarizeRunModelEfficiencyFromDisk([row], dir)).overall;
  assert.equal(duplicate.totalTokens, 1375);
  assert.equal(duplicate.tools.total, 3);
  assert.equal(duplicate.steps, 3);
});

test('retry receipts cannot escape the case, cross sessions or exceed the size limit', async t => {
  const dir = await tmp(t);
  const folder = path.join(dir, 'cases', 'A', 'turns');
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, '01-engine.json');
  const turn = { index: 1, sessionId: 'ses_1', messageID: 'second',
    retry_recovery: { first_message_id: 'first', first_assistant_id: 'a', first_engine_receipt: 'turns/01-engine.json' },
    steps: [{ id: 'b', tokens: { input: 30 } }] };
  const receipt = { sessionId: 'ses_1', messageID: 'first', messages: [
    { role: 'assistant', id: 'a', parentID: 'first', tokens: { input: 100 } },
    { role: 'assistant', id: 'other', parentID: 'wrong', tokens: { input: 700 } },
  ] };
  const check = async (expected, override, id = 'A') => {
    const r = (await summarizeRunModelEfficiencyFromDisk([{ case_id: id, turns: [{ ...turn,
      retry_recovery: { ...turn.retry_recovery, ...override } }] }], dir)).overall;
    assert.equal(r.totalTokens, expected);
    assert.equal(r.unresolvedRetryReceipts, expected === 30 ? 1 : 0);
  };
  await check(30);
  await writeFile(file, JSON.stringify(receipt));
  await check(130);
  await check(30, { first_engine_receipt: file });
  await check(30, { first_engine_receipt: 'turns/../turns/01-engine.json' });
  await check(30, { first_assistant_id: 'other' });
  await check(30, { first_message_id: 'foreign' });
  await check(30, {}, '../cases/A');
  // Link another case's receipt directory into an otherwise valid location.
  await mkdir(path.join(dir, 'cases', 'C'));
  await symlink(folder, path.join(dir, 'cases', 'C', 'turns'), 'junction');
  await check(30, {}, 'C');
  await writeFile(file, JSON.stringify({ ...receipt, sessionId: 'ses_2' }));
  await check(30);
  await writeFile(file, '{malformed');
  await check(30);
  await truncate(file, 9 * 1024 * 1024);
  await check(30);
});

function run(tokens, peak) {
  return {
    runId: 'run-' + tokens, platform: 'win32-x64', selected: ['A'], status: 'completed',
    counts: { flowCompleted: 1 }, cases: [{ case_id: 'A', status: 'completed', elapsedMs: 100 }],
    performance: { status: 'ok', overall: { desktop: { residentBytes: { max: peak } },
      cdp: { jsHeapUsedBytes: { max: peak / 10 } } } },
    modelEfficiency: { overall: { usageRecords: 1, totalTokens: tokens, tools: { modelInitiated: 1 } } },
  };
}

test('timeouts, halted and missing cases preserve raw values without ranking latency, tokens or resources', () => {
  const baseline = run(1000, 2000);
  for (const change of [
    { cases: [{ case_id: 'A', status: 'timeout' }] }, { cases: [] },
    { counts: { flowCompleted: 0 } }, { status: 'blocked' }, { selected: ['A', 'B'] },
  ]) {
    const cmp = compareRuns({ ...run(100, 1200), ...change }, baseline);
    assert.equal(cmp.comparable, false);
    assert.equal(cmp.resource.desktopResidentPeakBytes.after, 1200);
    assert.equal(cmp.modelEfficiency.totalTokens.before, 1000);
    for (const d of [cmp.resource.desktopResidentPeakBytes, cmp.resource.jsHeapUsedPeakBytes,
      cmp.modelEfficiency.totalTokens, cmp.modelEfficiency.modelInitiatedTools, cmp.latency.submitToAccepted.p50Ms]) {
      assert.equal(d.direction, null);
      assert.equal(d.delta, null);
      assert.equal(d.deltaPct, null);
      assert.ok(d.notComparableReason);
    }
    const md = renderPerfAndCompareMarkdown({ perfComparison: cmp }).join('\n');
    assert.match(md, /总 Token \| 1000 \| 100 \| 存在未完成用例/);
  }
});

test('valid runs keep their deltas, missing evidence suppresses only the affected comparisons', () => {
  const baseline = run(1000, 2000);
  const current = run(100, 1200);
  const ok = compareRuns(current, baseline);
  assert.equal(ok.comparable, true);
  assert.equal(ok.resource.desktopResidentPeakBytes.delta, -800);
  assert.equal(ok.modelEfficiency.totalTokens.direction, 'improved');
  current.performance.cases = { A: { desktop: { residentBytes: { count: 0 } } } };
  current.modelEfficiency.overall.unresolvedRetryReceipts = 1;
  const cmp = compareRuns(current, baseline);
  assert.equal(cmp.resource.desktopResidentPeakBytes.direction, null);
  assert.equal(cmp.resource.jsHeapUsedPeakBytes.direction, 'improved');
  assert.equal(cmp.modelEfficiency.totalTokens.direction, null);
  assert.match(cmp.modelEfficiency.totalTokens.notComparableReason, /首轮引擎回执/);
  current.modelEfficiency.overall.unresolvedRetryReceipts = 0;
  current.modelEfficiency.overall.usageRecords = 0;
  assert.equal(compareRuns(current, baseline).modelEfficiency.totalTokens.delta, null);
});
