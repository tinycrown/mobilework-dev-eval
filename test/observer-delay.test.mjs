import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNetworkTimeline } from '../src/network-timeline.mjs';
import { analyzeNetworkTimeline } from '../src/network-analysis.mjs';
import { buildApprovalFocusWindows } from '../src/mainthread-trace.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mw-observer-'));
  const timeline = createNetworkTimeline({ dir });
  t.after(async () => {
    await timeline.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    ...timeline,
    async rows() {
      const raw = await readFile(path.join(dir, 'network-timeline.ndjson'), 'utf8');
      return raw.trim().split('\n').map(JSON.parse);
    },
  };
}

test('collector heartbeat records only excess monotonic delay and preserves CDP attribution', async t => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const timeline = await fixture(t);
  const request = (requestId, method, timestamp) => timeline.observe('Network.requestWillBeSent', {
    requestId, timestamp, wallTime: timestamp + 1_700_000_000,
    initiator: method === 'OPTIONS' ? { requestId: 'p1' } : {},
    request: { method, url: 'http://localhost:6123/workspace/ws_1/mobilecoder/permission/per_1/reply' },
  });
  request('p1', 'POST', 1);
  for (const interval of [20, 34, 35, 120, 20]) {
    now += interval;
    t.mock.timers.tick(20);
  }
  request('pre', 'OPTIONS', 1.25);
  const stats = await timeline.close();
  assert.deepEqual(stats.observerDelay, {
    intervalMs: 20, thresholdMs: 15, samples: 5, count: 2, maxDelayMs: 100, dropped: 0,
  });
  assert.equal(stats.requests, 2);
  assert.equal(stats.openAtClose, 2);
  assert.equal(stats.observerErrors + stats.dropped, 0);
  const events = await timeline.rows();
  const delays = events.filter(e => e.kind === 'observer-delay');
  assert.deepEqual(delays.map(e => e.delayMs), [15, 100]);
  for (const e of delays) {
    assert.equal(e.endWallMs - e.startWallMs, e.delayMs);
    assert.equal(e.requestId, undefined);
    assert.equal(e.timestamp, undefined);
    assert.equal(e.wallTime, undefined);
  }
  assert.equal(events.at(-1).kind, 'end');
  assert.deepEqual(events.at(-1).observerDelay, stats.observerDelay);
  const without = events.filter(e => e.kind !== 'observer-delay');
  assert.deepEqual(analyzeNetworkTimeline(events), analyzeNetworkTimeline(without));
  assert.equal(buildApprovalFocusWindows(events).length, 1);
  assert.deepEqual(buildApprovalFocusWindows(events), buildApprovalFocusWindows(without));
  now += 250;
  t.mock.timers.tick(100);
  assert.equal((await timeline.close()).observerDelay.samples, 5);
  assert.deepEqual(await timeline.rows(), events);
});

test('a real Node pause produces a bounded observer interval without creating a request', async t => {
  const timeline = await fixture(t);
  const before = Date.now();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 75);
  await sleep(45);
  const stats = await timeline.close();
  const events = await timeline.rows();
  const pause = events.find(e => e.kind === 'observer-delay' && e.delayMs >= 40);
  assert.ok(pause);
  assert.ok(pause.endWallMs >= before && pause.endWallMs <= Date.now());
  assert.ok(Math.abs(pause.endWallMs - pause.startWallMs - pause.delayMs) < 0.001);
  assert.equal(stats.observerDelay.count, events.filter(e => e.kind === 'observer-delay').length);
  assert.equal(stats.requests, 0);
  assert.ok(stats.nodeEventLoopLag);
});
