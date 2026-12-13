import assert from 'node:assert/strict';
import test from 'node:test';
import { routeMeta } from '../src/network-timeline.mjs';
import { createSocketLifecycleTracker, summarizeSocketOccupancy } from '../src/socket-lifecycle.mjs';

function replay(path = '/activity/stream') {
  const origin = 'http://127.0.0.1:52000';
  const tracker = createSocketLifecycleTracker({ origin, routeMeta });
  let k = 1;
  const ev = (id, name, tick, params = {}, ph = 'i') => tracker.observeEvent({
    cat: 'netlog', id, ts: Math.round(tick * 1e6), name, ph,
    args: { params: typeof params === 'number' ? { source_dependency: { id: params } } : params },
  }, k);
  ev(1, 'URL_REQUEST_START_JOB', 1, { url: origin + path, method: 'GET' }, 'b');
  ev(1, 'HTTP_STREAM_JOB_CONTROLLER_BOUND', 1.01, 2);
  ev(2, 'HTTP_STREAM_REQUEST_STARTED_JOB', 1.02, 3);
  ev(3, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.1, 4);
  return {
    ev,
    end: (id, name, tick) => ev(id, name, tick, {}, 'e'),
    flush: (loss = false) => tracker.flushWindow(k++, { loss }),
    stop: () => tracker.flushAllRemaining(k),
  };
}

test('missing request end after rotation is not proof of an outstanding request', () => {
  const { flush, stop } = replay();
  flush();
  const request = stop().find(r => r.kind === 'request');
  assert.equal(request.openAtStop, null);
  assert.equal(request.endStatus, 'unobserved-after-rotation');
});

test('same job rebound never inherits a release or accepts a stale release on the new socket', () => {
  const { ev, end, flush } = replay();
  end(4, 'SOCKET_IN_USE', 1.2);
  ev(3, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.4, 5);
  end(5, 'SOCKET_IN_USE', 1.25);
  ev(1, 'CANCELLED', 2);
  end(5, 'SOCKET_IN_USE', 2.12);
  end(1, 'REQUEST_ALIVE', 2.13);
  const req = flush().find(r => r.kind === 'request');
  assert.deepEqual(req.segments.map(s => [s.socket, s.inUseEndAt]), [[4, 1.2], [5, 2.12]]);
  assert.equal(req.cancelToReleaseMs, 120);
});

test('old release cannot confirm a replacement SSE that has no release event', () => {
  const { ev, end, flush } = replay();
  end(4, 'SOCKET_IN_USE', 1.2);
  ev(2, 'HTTP_STREAM_REQUEST_STARTED_JOB', 1.3, 6);
  ev(6, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.4, 5);
  end(1, 'REQUEST_ALIVE', 2.1);
  const req = flush().find(r => r.kind === 'request');
  assert.equal(req.releaseStatus, 'pending-socket-release');
  assert.equal(req.cancelToReleaseMs, null);
});

test('missing earlier release cannot pull a late cancellation back to an old segment', () => {
  const { ev, end, flush, stop } = replay();
  ev(2, 'HTTP_STREAM_REQUEST_STARTED_JOB', 1.3, 6);
  ev(6, 'SOCKET_POOL_BOUND_TO_SOCKET', 1.4, 5);
  end(5, 'SOCKET_IN_USE', 1.8);
  ev(1, 'CANCELLED', 2);
  end(4, 'SOCKET_IN_USE', 2.12);
  end(1, 'REQUEST_ALIVE', 2.13);
  const rows = [...flush(), ...stop()];
  assert.equal(rows.find(r => r.kind === 'request').cancelToReleaseMs, null);
  assert.equal(rows.find(r => r.socket === 4).cancelAt, null);
});

test('request end, frozen active snapshots and delayed release merge into one binding across windows', () => {
  const { ev, end, flush, stop } = replay();
  ev(1, 'CANCELLED', 1.99);
  end(1, 'REQUEST_ALIVE', 2);
  const first = flush(true);
  const pending = summarizeSocketOccupancy(first, 1.95);
  assert.equal(pending.ambiguousCount, 1);
  assert.equal(pending.unknownReleaseCount, 0);
  end(4, 'SOCKET_IN_USE', 2.11);
  const rows = [...first, ...flush(), ...stop()];
  assert.equal(first.find(r => r.kind === 'active-sockets').sockets[0].bindings[0].inUseEndAt, null);
  assert.equal(rows.find(r => r.socket === 4).cancelToReleaseMs, 120);
  const summary = summarizeSocketOccupancy(rows, 2.05);
  assert.equal(summary.dataLoss, true);
  assert.equal(summary.confidence, 'degraded');
  assert.equal(summary.holders[0].status, 'degraded-by-loss');
  assert.equal(summary.unknownReleaseCount + summary.ambiguousCount, 0);
  assert.equal(summarizeSocketOccupancy(rows, 2.11).occupiedCount, 0);
});

test('closed sockets cannot remain possible occupants forever, even with a missing release', () => {
  const { end, flush, stop } = replay();
  const initial = flush();
  end(4, 'SOCKET_ALIVE', 2);
  const rows = [...initial, ...flush(), ...stop()];
  assert.equal(summarizeSocketOccupancy(rows, 1.9).unknownReleaseCount, 1);
  const after = summarizeSocketOccupancy(rows, 2.1);
  assert.equal(after.unknownReleaseCount + after.ambiguousCount + after.occupiedCount, 0);
  assert.equal(rows.find(r => r.socket === 4).releaseStatus, 'unknown');
});

test('observed response MIME refines SSE classification without storing any headers', () => {
  for (const [path, headers, expected] of [
    ['/workspace/ws_abcd/events', ['Content-Type: TEXT/EVENT-STREAM; charset=utf-8', 'X-Test: PRIVATE'], true],
    ['/activity/stream', { 'content-type': 'application/json', other: 'PRIVATE' }, false],
    ['/workspace/ws_abcd/events', ['Content-Type: text/event-stream-wrong'], false],
  ]) {
    const { ev, end, flush, stop } = replay(path);
    const snapshot = flush();
    ev(1, 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS', 1.2, { headers });
    end(4, 'SOCKET_IN_USE', 2);
    end(1, 'REQUEST_ALIVE', 2.1);
    const rows = [...snapshot, ...flush(), ...stop()];
    assert.equal(rows.find(r => r.kind === 'request').isSse, expected);
    assert.equal(rows.find(r => r.socket === 4).bindings[0].isSse, expected);
    assert.equal(summarizeSocketOccupancy(rows, 1.8).holders[0].isSse, expected);
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|Content-Type|content-type/);
  }
});
