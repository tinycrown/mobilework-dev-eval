import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createNetworkTimeline, routeMeta } from '../src/network-timeline.mjs';
import { createSocketLifecycleTracker, isSseRoute, summarizeSocketOccupancy } from '../src/socket-lifecycle.mjs';
import {
  analyzeMainThreadTrace,
  buildApprovalFocusWindows,
  classifyTraceEvent,
  createEventLoopLagMonitor,
  summarizeSidebarAB,
} from '../src/mainthread-trace.mjs';

test('MW-12: socket-lifecycle separates bindings, blocks negative rebound delays, isolates old-owner cancels & deduplicates unknown', () => {
  assert.equal(isSseRoute('/activity/stream'), true);
  assert.equal(isSseRoute('/workspace/:id/mobilecoder/event'), true);
  assert.equal(isSseRoute('/venusguard/api/v1/host/stream'), true);
  assert.equal(isSseRoute('/workspace/:id/events'), false);
  assert.equal(isSseRoute('/custom', 'text/event-stream; charset=utf-8'), true);

  const origin = 'http://127.0.0.1:52000';
  const tracker = createSocketLifecycleTracker({ origin, routeMeta });
  const ev = (id, name, time, ph = 'i', extra = {}, k = 1) => tracker.observeEvent({
    cat: 'netlog', id, name, ts: Math.round(time * 1e6), ph,
    args: { params: typeof extra === 'number' ? { source_dependency: { id: extra } } : extra },
  }, k);

  // Rebound SSE: binds socket 91 (released at 1.4), rebinds socket 92 (cancelled at 2.0, released at 2.12 -> +120ms, NOT -600ms!)
  ev(91, 'SOCKET_ALIVE', 1.0, 'b', {}, 1);
  ev(92, 'SOCKET_ALIVE', 1.5, 'b', {}, 1);
  ev(111, 'URL_REQUEST_START_JOB', 1.01, 'b', { url: origin + '/activity/stream', method: 'GET' }, 1);
  ev(111, 'HTTP_STREAM_JOB_CONTROLLER_BOUND', 1.02, 'i', 211, 1);
  ev(211, 'HTTP_STREAM_REQUEST_STARTED_JOB', 1.03, 'i', 301, 1);
  ev(301, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.3, 'i', 91, 1);
  ev(91, 'SOCKET_IN_USE', 1.4, 'e', {}, 1);
  ev(211, 'HTTP_STREAM_REQUEST_STARTED_JOB', 1.55, 'i', 302, 1);
  ev(302, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.6, 'i', 92, 1);
  ev(111, 'CANCELLED', 2.0, 'i', {}, 1);
  ev(92, 'SOCKET_IN_USE', 2.12, 'e', {}, 1);
  ev(111, 'REQUEST_ALIVE', 2.13, 'e', {}, 1);
  ev(91, 'SOCKET_ALIVE', 3.0, 'e', {}, 1);
  ev(92, 'SOCKET_ALIVE', 3.1, 'e', {}, 1);

  const win1 = tracker.flushWindow(1, { start: 0, end: 4000, loss: false });
  const req = win1.find(r => r.kind === 'request' && r.source === 111);
  const sock92 = win1.find(r => r.kind === 'socket-lifecycle' && r.socket === 92);
  assert.equal(req.cancelToReleaseMs, 120);
  assert.equal(sock92.cancelToReleaseMs, 120);

  // Late cancel on old owner (source 1) after socket 99 is reused by source 2 MUST NOT contaminate source 2!
  const t2 = createSocketLifecycleTracker({ origin, routeMeta });
  const ev2 = (id, name, time, ph = 'i', extra = {}) => t2.observeEvent({
    cat: 'netlog', id, name, ts: Math.round(time * 1e6), ph,
    args: { params: typeof extra === 'number' ? { source_dependency: { id: extra } } : extra },
  }, 1);
  ev2(99, 'SOCKET_ALIVE', 1.0, 'b');
  ev2(1, 'URL_REQUEST_START_JOB', 1.01, 'b', { url: origin + '/activity/stream', method: 'GET' });
  ev2(1, 'HTTP_STREAM_JOB_CONTROLLER_BOUND', 1.02, 'i', 10);
  ev2(10, 'HTTP_STREAM_REQUEST_STARTED_JOB', 1.03, 'i', 20);
  ev2(20, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.3, 'i', 99);
  ev2(99, 'SOCKET_IN_USE', 1.4, 'e');
  ev2(2, 'URL_REQUEST_START_JOB', 1.5, 'b', { url: origin + '/activity/stream', method: 'GET' });
  ev2(2, 'HTTP_STREAM_JOB_CONTROLLER_BOUND', 1.51, 'i', 11);
  ev2(11, 'HTTP_STREAM_REQUEST_STARTED_JOB', 1.52, 'i', 21);
  ev2(21, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.6, 'i', 99);
  ev2(1, 'CANCELLED', 2.0, 'i'); // old owner cancels AFTER socket 99 belongs to source 2!
  ev2(99, 'SOCKET_IN_USE', 2.12, 'e');
  ev2(99, 'SOCKET_ALIVE', 2.5, 'e');
  const w2 = t2.flushWindow(1, { start: 0, end: 3000, loss: false });
  const sock99 = w2.find(r => r.kind === 'socket-lifecycle' && r.socket === 99);
  assert.equal(sock99.cancelToReleaseMs, null);
  assert.equal(sock99.cancelAt, null);

  // Unknown release deduplication + dataLoss warning propagation
  const dupRecords = [
    { kind: 'window', k: 1, loss: true },
    { kind: 'socket-lifecycle', k: 1, loss: true, socket: 91, ownerSource: 1, method: 'GET', route: '/activity/stream', isSse: true, boundAt: 1.3, inUseEndAt: null },
    { kind: 'request', k: 1, loss: true, source: 1, method: 'GET', route: '/activity/stream', isSse: true, end: null, segments: [{ socket: 91, bound: 1.3 }] },
  ];
  const occ = summarizeSocketOccupancy(dupRecords, 2.0);
  assert.equal(occ.unknownReleaseCount, 1); // deduplicated, NOT 2!
  assert.equal(occ.dataLoss, true);
  assert.equal(occ.confidence, 'degraded');
});

test('MW-13: analyzeMainThreadTrace handles clipped inner spans, unnamed E, reverse/conflicting preflights & missing coverage', () => {
  assert.equal(classifyTraceEvent({ cat: 'v8.gc', name: 'MajorGC' }), 'gc');
  assert.equal(classifyTraceEvent({ cat: 'v8.execute', name: 'FunctionCall' }), 'v8_js');
  assert.equal(classifyTraceEvent({ cat: 'devtools.timeline', name: 'UpdateLayoutTree' }), 'layout_style');
  assert.equal(classifyTraceEvent({ cat: 'ipc', name: 'ChannelMojo::Send' }), 'ipc');

  // Clipped window wholly inside inner 250ms FunctionCall (nested in 300ms RunTask) + unnamed E event!
  const trace = [
    { pid: 10, tid: 1, ph: 'M', name: 'thread_name', args: { name: 'CrRendererMain' } },
    { pid: 10, tid: 2, ph: 'M', name: 'thread_name', args: { name: 'Chrome_IOThread' } },
    { pid: 10, tid: 1, ph: 'X', name: 'RunTask', cat: 'toplevel', ts: 1_000_000, dur: 300_000 },
    { pid: 10, tid: 1, ph: 'B', name: 'FunctionCall', cat: 'v8.execute', ts: 1_020_000 },
    { pid: 10, tid: 1, ph: 'E', ts: 1_270_000 }, // unnamed E!
    { pid: 10, tid: 2, ph: 'X', name: 'RunTask', cat: 'toplevel', ts: 1_000_000, dur: 300_000 },
  ];

  const main = analyzeMainThreadTrace(trace, {
    focusWindows: [
      { id: 'clipped', startSec: 1.05, endSec: 1.2 }, // 150ms wholly inside 250ms FunctionCall
      { id: 'uncovered', startSec: 50.0, endSec: 50.3 }, // outside traceWindows -> missing!
    ],
    traceWindows: [{ k: 1, minTsSec: 1.0, maxTsSec: 1.35, loss: false }],
  });
  assert.equal(main.longTaskCount, 1);
  assert.equal(main.windowCorrelations[0].coverageStatus, 'full');
  assert.equal(main.windowCorrelations[0].overlapByCategoryMs.v8_js, 150); // NOT toplevel!
  assert.equal(main.windowCorrelations[1].coverageStatus, 'missing');
  assert.equal(main.windowCorrelations[1].overlapByCategoryMs, null);

  // Two-pass approval matching: reverse arrival succeeds, conflicting identity rejected!
  const reverse = buildApprovalFocusWindows([
    { kind: 'request', requestId: 'o1', method: 'OPTIONS', initiatorRequestId: '1.1', route: '/workspace/:id/mobilecoder/permission/:id/reply', permissionId: 'per_a', timestamp: 10.25 },
    { kind: 'request', requestId: '1.1', method: 'POST', route: '/workspace/:id/mobilecoder/permission/:id/reply', permissionId: 'per_a', timestamp: 10.0 },
  ]);
  assert.equal(reverse.length, 1);
  assert.equal(reverse[0].id, '1.1');

  const conflicting = buildApprovalFocusWindows([
    { kind: 'request', requestId: '1.1', method: 'POST', route: '/workspace/:id/mobilecoder/permission/:id/reply', permissionId: 'per_a', workspaceId: 'ws_1', timestamp: 10.0 },
    { kind: 'request', requestId: 'o1', method: 'OPTIONS', initiatorRequestId: '1.1', route: '/workspace/:id/mobilecoder/permission/:id/reply', permissionId: 'per_b', workspaceId: 'ws_1', timestamp: 10.25 },
  ]);
  assert.equal(conflicting.length, 0);
});

test('MW-13: network-timeline records nodeEventLoopLag reliably and summarizeSidebarAB rejects HTTP 401 rounds', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-tl-lag-'));
  try {
    const tl = createNetworkTimeline({ dir });
    const deadline = Date.now() + 1500;
    while (tl.lagSnapshot().samples === 0 && Date.now() < deadline) await delay(20);
    const stats = await tl.close();
    assert.ok(stats.nodeEventLoopLag);
    assert.ok(stats.nodeEventLoopLag.samples > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const mon = createEventLoopLagMonitor({ resolutionMs: 10 });
  mon.start();
  const deadline = Date.now() + 300;
  while (mon.snapshot().samples === 0 && Date.now() < deadline) await delay(15);
  assert.ok(mon.stop().samples > 0);

  const ab = summarizeSidebarAB([
    { sidebarState: 'expanded', httpStatus: 401, valid: false, rendererFetchMs: 2.6, prePreflightMs: null, longTaskCount: 0, longTaskMaxMs: 0 },
    { sidebarState: 'collapsed', httpStatus: 401, valid: false, rendererFetchMs: 2.5, prePreflightMs: null, longTaskCount: 0, longTaskMaxMs: 0 },
    { sidebarState: 'expanded', httpStatus: 200, valid: true, rendererFetchMs: 320, prePreflightMs: 260, longTaskCount: 2, longTaskMaxMs: 250, nodeEventLoopLag: { p95Ms: 11 } },
    { sidebarState: 'collapsed', httpStatus: 200, valid: true, rendererFetchMs: 40, prePreflightMs: 2, longTaskCount: 0, longTaskMaxMs: 0, nodeEventLoopLag: { p95Ms: 11 } },
  ]);
  assert.equal(ab.validRounds, 2);
  assert.equal(ab.invalidRounds, 2);
  assert.equal(ab.comparison.prePreflightP50.deltaMs, -258);
});
