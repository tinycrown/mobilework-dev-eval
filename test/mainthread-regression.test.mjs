import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeMainThreadTrace,
  buildApprovalFocusWindows,
  classifyTraceEvent,
  extractThreadNames,
  normalizeTraceSpans,
} from '../src/mainthread-trace.mjs';

const thread = (pid, tid, name = 'CrRendererMain') =>
  ({ ph: 'M', name: 'thread_name', args: { name }, pid, tid });
const span = (pid, tid, ts, dur, name, cat) => ({ ph: 'X', pid, tid, ts, dur, name, cat });
const renderer = [
  thread(1, 11),
  span(1, 11, 1_000_000, 300_000, 'RunTask', 'toplevel'),
  span(1, 11, 1_010_000, 250_000, 'FunctionCall', 'v8.execute'),
];
const focusWindows = [{ id: 'inside', startSec: 1.05, endSec: 1.2 }];
const clean = { minTsSec: 1, maxTsSec: 1.3, loss: false };
const analyze = (events, options = {}) => analyzeMainThreadTrace(events, { focusWindows, ...options });

test('MW-13 excludes other tabs and IO, including IPC, on the pre-normalized collector path', () => {
  const events = [
    ...renderer,
    thread(2, 22),
    span(2, 22, 1_050_000, 100_000, 'MajorGC', 'v8.gc'),
    thread(1, 12, 'Chrome_IOThread'),
    span(1, 12, 1_060_000, 50_000, 'Mojo', 'ipc'),
  ];
  const spans = normalizeTraceSpans(events, extractThreadNames(events));
  const opts = { preNormalized: true, traceWindows: [clean] };
  const ambiguous = analyze(spans, opts);
  assert.equal(ambiguous.rendererStatus, 'ambiguous');
  assert.equal(ambiguous.longTaskCount, null);
  assert.equal(ambiguous.windowCorrelations[0].overlapByCategoryMs, null);
  const bound = analyze(spans, { ...opts, targetPid: 1, targetTid: 11 });
  assert.equal(bound.rendererStatus, 'bound');
  assert.equal(bound.longTaskCount, 1);
  assert.equal(bound.gc.count, 0);
  assert.equal(bound.ipc.count, 0);
  assert.deepEqual(bound.windowCorrelations[0].overlapByCategoryMs, { v8_js: 150 });
  for (const options of [{ targetPid: 3 }, { targetPid: 1, targetTid: 12 }]) {
    const missing = analyze(spans, { ...opts, ...options });
    assert.equal(missing.rendererStatus, 'missing');
    assert.equal(missing.windowCorrelations[0].accountedTotalMs, null);
  }
});

test('MW-13 cannot substitute unlabelled threads or infer a unique thread from PID alone', () => {
  const noMeta = analyze(renderer.slice(1), { targetPid: 1 });
  assert.equal(noMeta.rendererStatus, 'missing');
  assert.equal(noMeta.windowCorrelations[0].overlapByCategoryMs, null);
  const events = [...renderer, thread(1, 13)];
  assert.equal(analyze(events, { targetPid: 1 }).rendererStatus, 'ambiguous');
  assert.equal(analyze(events, { targetPid: 1, targetTid: 11 }).rendererThreadKey, '1:11');
});

test('MW-13 no collected windows or invalid windows yield missing coverage, never a zero-duration inference', () => {
  assert.equal(analyze(renderer).windowCorrelations[0].coverageStatus, 'unknown');
  for (const traceWindows of [
    [], [null], [{ ...clean, loss: true }], [{ ...clean, timedOut: true }], [{ ...clean, targetMissing: true }],
    [{ ...clean, targetPid: 2 }], [{ ...clean, targetTid: 12 }], [{ ...clean, maxTsSec: null }],
  ]) {
    const [win] = analyze(renderer, { traceWindows }).windowCorrelations;
    assert.equal(win.coverageStatus, 'missing');
    assert.equal(win.overlapByCategoryMs, null);
    assert.equal(win.accountedTotalMs, null);
    assert.equal(win.unaccountedMs, null);
  }
});

test('MW-13 sub-millisecond gaps and losses cannot disappear into rounded preflight coverage', () => {
  const part1 = { ...clean, maxTsSec: 1.1 };
  const gap = { minTsSec: 1.1, maxTsSec: 1.1005 };
  const part2 = { ...clean, minTsSec: 1.1005 };
  for (const traceWindows of [[part1, part2], [part2, { ...gap, loss: true }, part1]]) {
    const [win] = analyze(renderer, { traceWindows }).windowCorrelations;
    assert.equal(win.coverageStatus, 'partial');
    assert.equal(win.overlapByCategoryMs, null);
  }
  const [win] = analyze(renderer, { traceWindows: [part2, part1, gap] }).windowCorrelations;
  assert.equal(win.coverageStatus, 'full');
  assert.equal(win.accountedTotalMs, 150);
});

test('MW-13 approval identity requires a unique POST and preflight, regardless of delivery order', () => {
  const post = {
    kind: 'request', route: '/workspace/:id/mobilecoder/permission/:id/reply', method: 'POST', requestId: '1.1',
    timestamp: 10, originKey: 'origin-1', workspaceId: 'ws_a', permissionId: 'per_a', hop: 0,
  };
  const pre = { ...post, method: 'OPTIONS', requestId: '2', timestamp: 10.25, initiatorRequestId: post.requestId };
  assert.deepEqual(buildApprovalFocusWindows([pre, post]), [{
    id: '1.1', permissionId: 'per_a', workspaceId: 'ws_a', startSec: 10, endSec: 10.25,
  }]);
  for (const rows of [
    [post, post, pre], [pre, pre, post], [post, { ...pre, hop: 1 }],
    [post, pre, { ...pre, requestId: '3' }], [post, pre, { ...post, method: 'GET' }],
    [post, { ...pre, route: undefined }], [post, { ...pre, permissionId: 'per_b' }],
    [post, { ...pre, workspaceId: 'ws_b' }], [post, { ...pre, originKey: 'origin-2' }],
    [post, { ...pre, requestId: undefined }], [post, { ...pre, timestamp: 9.9 }],
  ]) assert.deepEqual(buildApprovalFocusWindows(rows), []);
});

test('MW-13 a named unmatched E cannot close an open task, and user timing marks are not GC', () => {
  const events = [
    thread(1, 11),
    { ph: 'B', pid: 1, tid: 11, name: 'RunTask', cat: 'toplevel', ts: 1_000_000 },
    { ph: 'E', pid: 1, tid: 11, name: 'MissingBegin', ts: 1_010_000 },
    { ph: 'E', pid: 1, tid: 11, ts: 1_300_000 },
  ];
  const result = analyze(events);
  assert.equal(result.longTaskCount, 1);
  assert.equal(result.topLongTasks[0].durMs, 300);
  assert.equal(classifyTraceEvent({ cat: 'blink.user_timing', name: 'performance.mark' }), 'other');
  assert.equal(classifyTraceEvent({ cat: 'devtools.timeline', name: 'Commit' }), 'paint_composite');
});

test('MW-13 counts microsecond IPC, layout and V8 wall time exactly once inside a longer RunTask', () => {
  const events = [
    thread(1, 11),
    span(1, 11, 1_049_000, 5_000, 'ThreadControllerImpl::RunTask', 'toplevel'),
    span(1, 11, 1_050_000, 2_000, 'RunMicrotasks', 'v8.execute'),
    span(1, 11, 1_050_010, 250, 'StyleRecalc', 'devtools.timeline'),
    span(1, 11, 1_050_260, 400, 'ChannelMojo::OnMessageReceived', 'toplevel'),
    span(1, 11, 1_050_360, 100, 'V8.GC_SCAVENGER', 'v8.gc'),
    span(1, 11, 1_050_660, 250, 'StyleRecalc', 'devtools.timeline'),
    span(1, 11, 1_050_910, 100, 'PrePaint', 'devtools.timeline'),
    span(1, 11, 1_054_000, 2_000, 'RunTask', 'toplevel'),
    span(1, 11, 1_054_000, 2_000, 'BlinkScheduler_PerformMicrotaskCheckpoint', 'toplevel'),
  ];
  const [win] = analyze(events, { traceWindows: [clean] }).windowCorrelations;
  assert.deepEqual(win.overlapByCategoryMs, {
    gc: 0.1, paint_composite: 0.1, layout_style: 0.5, ipc: 0.3, v8_js: 3, toplevel: 2,
  });
  assert.equal(win.shortSpanCount, 5);
  assert.equal(win.shortSpanExclusiveMs, 1);
  assert.deepEqual(win.topExclusiveEvents.find(e => e.name === 'StyleRecalc'),
    { name: 'StyleRecalc', category: 'layout_style', count: 2, exclusiveMs: 0.5 });
  assert.equal(win.observedBusyMs, 6);
  assert.equal(win.observedBusyPct, 4);
  assert.equal(win.unaccountedMs, 144);
  assert.equal(win.idleMs, null);
  assert.equal(win.longestTopLevelOverlapMs, 4);
  assert.equal(win.longestTopLevelTaskMs, 5);
});

test('MW-13 many short spans are aggregated by event without inflating the enclosing task', () => {
  const events = [
    thread(1, 11), span(1, 11, 1_050_000, 150_000, 'RunTask', 'toplevel'),
    ...Array.from({ length: 10_000 }, (_, i) => span(1, 11, 1_050_000 + i * 15, 11, 'FunctionCall', 'v8.execute')),
  ];
  const kept = normalizeTraceSpans(events, extractThreadNames(events));
  const [win] = analyze(kept, { traceWindows: [clean], preNormalized: true }).windowCorrelations;
  assert.deepEqual(win.overlapByCategoryMs, { v8_js: 110, toplevel: 40 });
  assert.equal(win.accountedTotalMs, win.windowMs);
  assert.equal(win.shortSpanCount, 10_000);
  assert.equal(win.observedBusyPct, 100);
  assert.deepEqual(win.topExclusiveEvents[0],
    { name: 'FunctionCall', category: 'v8_js', count: 10_000, exclusiveMs: 110 });
});

test('MW-13 event names cannot expose source URLs, dynamic mark labels or trace arguments', () => {
  const events = [
    thread(1, 11),
    { ...span(1, 11, 1_050_000, 90_000, 'https://example.invalid/sensitive?a=1', 'v8.execute'),
      args: { data: { functionName: 'sensitive', url: 'file:///sensitive.js' } } },
    span(1, 11, 1_051_000, 200, 'sensitive', 'blink.user_timing'),
    span(1, 11, 1_052_000, 700, 'C:\\sensitive\\file.js', 'v8.execute'),
  ];
  const normalized = normalizeTraceSpans(events, extractThreadNames(events));
  assert.doesNotMatch(JSON.stringify(normalized), /sensitive/);
  normalized[0].script = 'file:///sensitive.js';
  normalized[0].name = 'file:///sensitive.js';
  const result = analyze(normalized, { preNormalized: true, traceWindows: [clean] });
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  assert.equal(result.windowCorrelations[0].topExclusiveEvents[0].name, 'unknown');
});

test('MW-13 a loss or coverage gap does not imply an idle renderer', () => {
  const [missing] = analyze(renderer, { traceWindows: [] }).windowCorrelations;
  assert.equal(missing.observedBusyMs, null);
  assert.equal(missing.observedBusyPct, null);
  assert.equal(missing.idleMs, null);
  assert.equal(missing.longestTopLevelOverlapMs, null);
  assert.deepEqual(missing.topExclusiveEvents, []);
  const [empty] = analyze(renderer, {
    traceWindows: [{ minTsSec: 1, maxTsSec: 2 }],
    focusWindows: [{ startSec: 1.5, endSec: 1.7 }],
  }).windowCorrelations;
  assert.equal(empty.observedBusyMs, 0);
  assert.equal(empty.idleMs, null);
  assert.equal(empty.unaccountedMs, 200);
  assert.equal(empty.dominantCategory, 'unattributed');
});
