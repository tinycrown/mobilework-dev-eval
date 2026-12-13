import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import {
  createPerfSampler, createWindowsPersistentSampler, parseMacPsTree,
} from '../src/perf-sampler.mjs';

const winRow = { pid: 11, ppid: 1, creationId: 'a', name: 'electron.exe', residentBytes: 321 };
const toolRow = { pid: 12, ppid: 11, creationId: 'b', name: 'bun.exe', residentBytes: 55 };
const desktop = {
  enabled: true, platform: 'win32', intervalMs: 60_000,
  getDesktopRuntime: () => ({pid: 11, creationId: 'a'}),
};
function fakeWorker() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => { child.killed = true; };
  child.reply = () => child.stdout.write(JSON.stringify({ok: true, processes: [winRow]}) + '\n');
  return child;
}

test('Windows first census can exceed the warm budget; warm failures back off and never overlap', async t => {
  const worker = fakeWorker();
  let starts = 0;
  const sampler = createWindowsPersistentSampler({
    spawnFn: () => { starts++; return worker; }, startupTimeoutMs: 5000, retryDelayMs: 5000,
  });
  t.after(() => sampler.close());
  const first = sampler.query([11], {timeoutMs: 5});
  await assert.rejects(sampler.query([11]), /仍在进行中/);
  await sleep(15);
  worker.reply();
  assert.deepEqual(await first, [winRow]);
  await assert.rejects(sampler.query([11], {timeoutMs: 5}), /采样超时/);
  assert.equal(worker.killed, true);
  await assert.rejects(sampler.query([11]), {code: 'SAMPLER_BACKOFF'});
  assert.equal(starts, 1);
});

test('Windows asynchronous stdin EPIPE rejects only the active sample; old worker events are ignored', async t => {
  const a = fakeWorker(), b = fakeWorker();
  const workers = [a, b];
  const sampler = createWindowsPersistentSampler({ spawnFn: () => workers.shift(), retryDelayMs: 0 });
  t.after(() => sampler.close());
  const first = sampler.query([11]);
  queueMicrotask(() => a.stdin.emit('error', Object.assign(Error('write EPIPE'), {code:'EPIPE'})));
  await assert.rejects(first, /EPIPE/);
  const second = sampler.query([11]);
  a.emit('exit', 1);
  a.stdin.emit('error', Error('late EPIPE'));
  b.reply();
  assert.deepEqual(await second, [winRow]);
  assert.equal(sampler.restarts, 1);
});

test('A busy channel contributes only one missing tick and a slow boundary does not block a case', async () => {
  const hold = Promise.withResolvers();
  let reads = 0, busy = false;
  const sampler = createPerfSampler({
    ...desktop,
    osCollector: async () => ++reads === 1 ? hold.promise : [winRow],
    readCdpMetrics: async () => [{name:'Nodes', value:0}],
    isCdpBusy: () => busy,
  });
  await sampler.start();
  busy = true;
  const skipped = await sampler.sampleNow('periodic');
  assert.equal(skipped.osSkipped, true);
  assert.equal(skipped.cdpSkipped, true);
  hold.resolve([winRow]);
  await new Promise(resolve => setImmediate(resolve));
  busy = false;
  await sampler.sampleNow('periodic');
  const summary = await sampler.finalize();
  assert.equal(summary.samples, 4);
  assert.equal(summary.coverage, 0.75);
  for (const stats of [summary.channels.cdp, summary.channels.os]) {
    assert.equal(stats.total, 4);
    assert.equal(stats.skipped, 1);
    assert.equal(stats.valid, 3);
    assert.equal(stats.coverage, 0.75);
  }
  assert.equal(summary.status, 'partial');
});

test('Missing metrics stay unavailable even if an empty process object or empty CDP array arrived', async () => {
  const sampler = createPerfSampler({
    ...desktop,
    osCollector: async () => [{pid:11, creationId:'a', residentBytes:null}],
    readCdpMetrics: async () => [],
  });
  await sampler.start();
  const result = await sampler.finalize();
  assert.equal(result.status, 'failed');
  assert.equal(result.channels.os.valid, 0);
  assert.equal(result.channels.cdp.valid, 0);
  assert.equal(result.coverage, 0);
  assert.ok(sampler.getSamples().every(s => !s.desktop && !s.cdp));
  const lostOS = createPerfSampler({
    ...desktop, osCollector: async () => [], readCdpMetrics: async () => ({domNodes: 1}),
  });
  await lostOS.start();
  assert.equal((await lostOS.finalize()).status, 'partial');
});

test('A combined census separates the isolated subtree and preserves labels after process exit', async () => {
  const queries = [], hold = Promise.withResolvers();
  const sampler = createPerfSampler({
    ...desktop, osCollector: async roots => {
      queries.push(roots);
      return roots.includes(12) ? hold.promise : [winRow];
    },
  });
  await sampler.start();
  sampler.registerIsolatedPid(12, 'bun-replay');
  const sample = sampler.sampleNow('isolated-spawn', {boundary:true});
  sampler.unregisterIsolatedPid(12);
  const done = sampler.finalize();
  hold.resolve([winRow, toolRow]);
  const [row, result] = await Promise.all([sample, done]);
  assert.deepEqual(queries, [[11],[11,12],[11]]);
  assert.equal(row.desktop.residentBytes, 321);
  assert.equal(row.isolated.residentBytes, 55);
  assert.deepEqual(row.isolated.labels, ['bun-replay']);
  assert.equal(row.isolated.byRole['tool-subprocess'].processCount, 1);
  assert.equal(row.isolated.byRole['electron-main'], undefined);
  assert.equal(result.samples, 3);
  assert.equal(sampler.getSamples().length, 3);
  assert.equal(result.overall.isolated.sampleCount, 1);
});

test('Isolated-only runs account for registered PID windows without expecting desktop/CDP samples', async () => {
  const slow = Promise.withResolvers();
  const sampler = createPerfSampler({ enabled: true, osCollector: async () => slow.promise });
  await sampler.start();
  await sampler.enterCase('BND-SES-03');
  sampler.registerIsolatedPid(12);
  const pending = sampler.sampleNow('isolated-spawn');
  sampler.unregisterIsolatedPid(12);
  await sampler.leaveCase('BND-SES-03');
  slow.resolve([toolRow]);
  await pending;
  const result = await sampler.finalize();
  assert.equal(result.status, 'ok');
  assert.equal(result.channels.os.total, 1);
  assert.equal(result.channels.os.coverage, 1);
  assert.equal(result.channels.cdp.total, 0);
  assert.equal(result.channels.cdp.coverage, null);
  assert.equal(result.eligibleSamples, 1);
});

test('Late settlement remains assigned to the case without changing the original business peak', async () => {
  let row = winRow;
  const sampler = createPerfSampler({...desktop, osCollector: async () => [row]});
  await sampler.start();
  await sampler.enterCase('OPS-C03');
  await sampler.leaveCase('OPS-C03');
  row = {...row, residentBytes: 700};
  sampler.setPhase('late-settlement', 'OPS-C03');
  await sampler.sampleNow('periodic');
  sampler.setPhase('idle', null);
  const summary = await sampler.finalize();
  const record = summary.cases['OPS-C03'];
  assert.equal(record.sampleCount, 2);
  assert.equal(record.desktop.residentBytes.max, 321);
  assert.equal(record.lateSettlement.sampleCount, 1);
  assert.equal(record.lateSettlement.desktop.residentBytes.max, 700);
  assert.equal(sampler.getSamples().at(-1).caseId, null);
});

test('macOS checks the live root creation time and executable on every sample', async () => {
  const stamp = 'Sat Dec  5 01:02:03 2026';
  const rows = [
    stamp + ' /Applications/My Apps/Electron.app/Contents/MacOS/Electron --user-data-dir=/Users/test',
    stamp + ' /usr/bin/python3 job.py',
    'Sat Dec  5 01:02:04 2026 /Apps/Electron',
  ];
  const sampler = createPerfSampler({
    enabled:true, platform:'darwin',
    getDesktopRuntime: () => ({pid:11, creationId:stamp}),
    osCollector: async () => parseMacPsTree('11 1 12 00:00.11 ' + rows.shift()),
  });
  await sampler.start();
  await sampler.sampleNow('periodic');
  const summary = await sampler.finalize();
  assert.equal(summary.channels.os.valid, 1);
  assert.equal(summary.creationMismatchCount, 2);
  assert.equal(summary.status, 'partial');
});
