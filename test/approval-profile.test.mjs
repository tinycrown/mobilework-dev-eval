import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeApprovalProfile } from '../src/approval-profile.mjs';

const bracket = { beforeStartSec: 9.99, afterStartSec: 10.01, beforeStopSec: 10.09, afterStopSec: 10.11 };
const win = { id: '123.45', startSec: 10.01, endSec: 10.03, privateValue: 'PRIVATE' };
const frame = (id, functionName, children = [], url = 'http://localhost:4000/PRIVATE/app-123.js?secret=PRIVATE#foo') =>
  ({ id, callFrame: { functionName, url, scriptId: 'PRIVATE', lineNumber: 0, columnNumber: 234 }, children });

function fixture() {
  return {
    startTime: 10_000_000, endTime: 10_100_000,
    nodes: [
      frame(1, '(root)', [2, 5]),
      frame(2, 'renderPane', [3, 4]),
      frame(3, 'parseIds'),
      frame(4, 'unsafe/PRIVATE', [], 'data:text/javascript,PRIVATE.js'),
      frame(5, '(idle)', [], ''),
    ],
    samples: Array.from({ length: 100 }, (_, i) => i < 10 || i >= 30 ? 5 : (i % 4 === 0 ? 4 : 3)),
    timeDeltas: [0, ...Array(99).fill(1000)],
  };
}

test('approval windows use cumulative microsecond deltas, half-open bounds and only sanitized call sites', () => {
  const profile = fixture();
  const analysis = analyzeApprovalProfile(profile, [win, { ...win, startSec: 10.03, endSec: 10.04 }], bracket);
  assert.equal(analysis.clockAligned, true);
  assert.equal(analysis.medianIntervalMs, 1);
  const [active, idle] = analysis.windows;
  assert.equal(active.status, 'ok');
  assert.equal(active.sampleCount, 20);
  assert.equal(active.validSamples, 20);
  assert.equal(active.coverageRatio, 1);
  assert.equal(active.maxGapMs, 1);
  assert.deepEqual(active.topLeaves[0], {
    functionName: 'parseIds', script: 'app-123.js', line: 1, column: 235, samples: 15, share: 0.75,
  });
  assert.equal(active.topLeaves[1].functionName, '(redacted)');
  assert.equal(active.topLeaves[1].script, null);
  assert.equal(active.topAncestors[0].samples, 20);
  assert.deepEqual(active.topStacks[0].frames.map(f => f.functionName), ['renderPane', 'parseIds']);
  assert.equal(idle.topLeaves[0].functionName, '(idle)');
  assert.equal(idle.sampleCount, 10);
  assert.doesNotMatch(JSON.stringify(analysis), /PRIVATE|localhost|http:|scriptId|timeDeltas|nodes/);
});

test('both monotonic boundaries must be independently bracketed, without offset guessing', () => {
  for (const b of [null, {}, { ...bracket, afterStartSec: 9.999 },
    { ...bracket, beforeStopSec: 10.101 }, { ...bracket, afterStartSec: 11 }]) {
    const result = analyzeApprovalProfile(fixture(), [win], b);
    assert.equal(result.clockAligned, false);
    assert.equal(result.windows[0].status, 'clock-mismatch');
    assert.deepEqual(result.windows[0].topStacks, []);
  }
});

test('short, truncated and sparse windows publish no stack attribution', () => {
  const profile = fixture();
  // Six valid samples at the start of the window followed by a 14 ms hole.
  profile.timeDeltas.splice(16, 15, 15000);
  profile.samples.splice(16, 14);
  const { windows } = analyzeApprovalProfile(profile, [win,
    { ...win, endSec: 10.013 }, { ...win, startSec: 9.99 }, { ...win, endSec: 10.12 },
    { ...win, endSec: win.startSec }], bracket);
  assert.deepEqual(windows.map(w => w.status), [
    'low-coverage', 'insufficient-samples', 'outside-profile', 'outside-profile', 'invalid-window',
  ]);
  assert.equal(windows[0].maxGapMs, 15);
  assert.equal(windows[0].validSamples, 6);
  for (const w of windows) assert.deepEqual([...w.topLeaves, ...w.topAncestors, ...w.topStacks], []);
});

test('unresolvable samples, cyclic profiles and broken time series fail closed', () => {
  const profile = fixture();
  profile.nodes[2].children.push(2);
  assert.equal(analyzeApprovalProfile(profile, [win], bracket).windows[0].status, 'insufficient-samples');
  const missing = fixture();
  missing.samples[12] = missing.samples[16] = missing.samples[18] = 404;
  assert.equal(analyzeApprovalProfile(missing, [win], bracket).windows[0].status, 'low-coverage');
  for (const broken of [{ samples: [] }, { nodes: null }, { timeDeltas: [NaN], samples: [3] },
    { timeDeltas: [-1000], samples: [3] }]) {
    const [result] = analyzeApprovalProfile({ ...fixture(), ...broken }, [win], bracket).windows;
    assert.equal(result.status, 'invalid-profile');
    assert.deepEqual(result.topLeaves, []);
  }
});

test('recursive frames count each ancestor once per sample, back-ordered ticks keep their own samples', () => {
  const profile = fixture();
  profile.nodes[2].children.push(6);
  profile.nodes.push(frame(6, 'renderPane', [7]), frame(7, 'leaf', [], 'C:\\PRIVATE\\app.mjs'));
  profile.samples.fill(7);
  profile.timeDeltas.splice(10, 3, 2000, -1000, 2000);
  const [result] = analyzeApprovalProfile(profile, [win], bracket).windows;
  assert.equal(result.status, 'ok');
  assert.equal(result.topLeaves[0].script, 'app.mjs');
  assert.equal(result.topAncestors.find(f => f.functionName === 'renderPane').samples, 20);
  assert.equal(result.topAncestors.length, 2);
  assert.equal(result.maxGapMs, 1);
});
