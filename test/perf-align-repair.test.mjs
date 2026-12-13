import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { alignResourceSamplesToCases } from '../src/perf-align.mjs';
import { writeReport } from '../src/report.mjs';

function align(row, samples, options) {
  return alignResourceSamplesToCases(samples, [row], { intervalMs: 1000, ...options })[row.case_id];
}

test('isolated stages never inherit the desktop peak, CPU or renderer heap, even without an isolated reading', () => {
  const row = { case_id: 'BND-SES-03', transport: null, started_at: 1000, ended_at: 3400 };
  const sample = { ts: 1200, caseId: row.case_id, desktop: { residentBytes: 2498637824, cpuPercent: 142.56 },
    cdp: { jsHeapUsedBytes: 1000 } };
  const observed = align(row, [
    sample,
    { ...sample, ts: 1500, trigger: 'isolated-spawn', isolated: { residentBytes: 194416640, cpuPercent: null } },
    { ...sample, ts: 3200, isolated: null },
  ]);
  assert.equal(observed.scope, 'isolated');
  const bucket = observed.stages.unknown;
  assert.equal(bucket.residentPeakBytes, 194416640);
  assert.equal(bucket.cpuAvgPercent, null);
  assert.equal(bucket.jsHeapPeakBytes, null);
  assert.equal(bucket.osValidSamples, 1);
  assert.equal(bucket.cdpValidSamples, 0);
  assert.equal(bucket.cdpCoverage, null);
  assert.equal(bucket.status, 'partial');
  assert.equal(align(row, [sample]).stages.unknown.status, 'insufficient_samples');
  const local = align({ ...row, case_id: 'OTHER' }, [{ ...sample, caseId: 'OTHER' }], { isolatedCaseIds: new Set(['OTHER']) });
  assert.equal(local.stages.unknown.residentPeakBytes, null);
});

test('desktop stage requires a matching case ID, a business timestamp and usable measurements', () => {
  const row = { case_id: 'A', transport: 'desktop', started_at: 1000, ended_at: 4000 };
  const unrelated = { ts: 2000, desktop: { residentBytes: 999 } };
  const owned = { ...unrelated, caseId: 'A' };
  const empty = { ts: 2800, caseId: 'A', desktop: { residentBytes: null }, cdp: { jsHeapUsedBytes: null } };
  const result = align(row, [
    unrelated, { ...owned, caseId: 'B' }, { ...owned, inCooldown: true }, { ...owned, ts: 4001 },
    { ...owned, phase: 'cooldown' }, { ...owned, trigger: 'cooldown' }, { ...owned, phase: 'late-settlement' },
    { ...owned, desktop: { residentBytes: 10, cpuPercent: 0 }, isolated: { residentBytes: 22 }, cdp: { jsHeapUsedBytes: 12 } },
    empty,
    { ...empty, ts: 3200, isolated: { residentBytes: 33 }, cdp: { jsHeapUsedBytes: 35 } },
  ]);
  const bucket = result.stages.unknown;
  assert.equal(result.totalSamples, 3);
  assert.equal(bucket.status, 'partial');
  assert.equal(bucket.residentPeakBytes, 10);
  assert.equal(bucket.cpuAvgPercent, 0);
  assert.equal(bucket.jsHeapPeakBytes, 35);
  assert.equal(bucket.osValidSamples, 1);
  assert.equal(bucket.cdpValidSamples, 2);
  assert.equal(bucket.validSamples, 2);
  assert.equal(bucket.coverage, 0.6667);
  assert.equal(bucket.osCoverage, 0.3333);
  assert.equal(bucket.cdpCoverage, 0.6667);
  const missing = align(row, [empty, { ...empty, ts: 3000 }]).stages.unknown;
  assert.equal(missing.validSamples, 0);
  assert.equal(missing.coverage, 0);
  assert.equal(missing.status, 'insufficient_samples');
});

test('one short isolated tool sample does not make a sub-interval stage sufficient', () => {
  const row = { case_id: 'BND-OPS-02', started_at: 1000, ended_at: 4000,
    special: { toolExecutions: [{ startedAt: new Date(2200).toISOString(), endedAt: new Date(2650).toISOString() }] } };
  const tool = align(row, [{ ts: 2300, caseId: row.case_id, isolated: { residentBytes: 1048576 } }]).stages.tool_execution;
  assert.equal(tool.status, 'insufficient_samples');
  assert.equal(tool.osValidSamples, 1);
  assert.equal(tool.residentPeakBytes, null);
});

test('recovered and unresolved cases keep late settlement separate from the original assistant and tool windows', () => {
  const row = { case_id: 'OPS-C03', started_at: 1000, ended_at: 4000,
    desktop_transition_guard: { original_ended_at: 4000, late_started_at: 4300, late_ended_at: 7800 },
    turns: [{ steps: [{ time: { created: 500, completed: 7800 } }], tools: [{ time: { start: 3000, end: 6200 } }] }] };
  const late = { caseId: row.case_id, ts: 4600, phase: 'late-settlement', desktop: { residentBytes: 4000 } };
  const samples = [
    { ts: 2100, caseId: row.case_id, desktop: { residentBytes: 30 } },
    { ts: 3300, caseId: row.case_id, desktop: { residentBytes: 50 } },
    { ts: 4200, caseId: row.case_id, desktop: { residentBytes: 5555 } },
    late, { ...late, inCooldown: true }, { ...late, caseId: 'else' }, { ...late, ts: 8000 },
  ];
  for (const ended_at of [4000, 7800]) {
    const r = align({ ...row, ended_at }, samples);
    assert.equal(r.caseDurationMs, 3000);
    assert.equal(r.totalSamples, 2);
    assert.equal(r.stages.model_request.durationMs, 2000);
    assert.equal(r.stages.model_request.residentPeakBytes, 30);
    assert.equal(r.stages.overlap.durationMs, 1000);
    assert.equal(r.stages.overlap.residentPeakBytes, 50);
    assert.equal(r.lateSettlement.durationMs, 3500);
    assert.equal(r.lateSettlement.sampleCount, 1);
    assert.equal(r.lateSettlement.residentPeakBytes, 4000);
  }
});

test('reports separate late approvals from assists and late samples from the initial window', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mw-alignment-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const row = { case_id: 'OPS-C03', started_at: 1000, ended_at: 4000, status: 'timeout',
    desktop_transition_guard: { late_started_at: 4100, late_ended_at: 7000 },
    turns: [{ index: 1, late_approvals: [
      { requestId: 'per_late', kind: 'permission', detected_at: 4500, elapsed_ms: 2200, auto_failed: true,
        status: 'stopped', reason: 'unverified-tool' },
    ] }] };
  const stageAlignment = alignResourceSamplesToCases([
    { ts: 5100, caseId: row.case_id, phase: 'late-settlement', desktop: { residentBytes: 1048576 } },
  ], [row], { intervalMs: 1000 });
  const result = await writeReport(dir, { runId: 'late', status: 'blocked', performance: { stageAlignment } }, [row]);
  assert.equal(result.counts.approvalAssisted, 0);
  assert.equal(result.counts.autoApprovalFailed, 1);
  assert.equal(result.cases[0].lateApprovals[0].turn, 1);
  assert.equal(result.cases[0].lateApprovals[0].requestId, 'per_late');
  assert.equal(result.cases[0].lateApprovals[0].elapsed_ms, 2200);
  const md = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.match(md, /补结算期间的审批/);
  assert.match(md, /per_late .*2200 .*已中止并清卡 .*unverified-tool/);
  assert.match(md, /OPS-C03 .*桌面 .*补结算 .*2900 .*1\.00/);
});
