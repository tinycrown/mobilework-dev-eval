function parseEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function mergeIntervals(intervals) {
  const valid = intervals
    .filter(item => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)
    .sort((a, b) => a.start - b.start);
  if (!valid.length) return [];
  const merged = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i += 1) {
    const prev = merged[merged.length - 1];
    if (valid[i].start <= prev.end) prev.end = Math.max(prev.end, valid[i].end);
    else merged.push({ ...valid[i] });
  }
  return merged;
}

function inIntervals(ts, intervals) {
  return intervals.some(item => ts >= item.start && ts <= item.end);
}

function totalDurationMs(intervals) {
  return intervals.reduce((sum, item) => sum + Math.max(0, item.end - item.start), 0);
}

function intersectIntervals(aList, bList) {
  const out = [];
  for (const a of aList) {
    for (const b of bList) {
      const start = Math.max(a.start, b.start);
      const end = Math.min(a.end, b.end);
      if (end > start) out.push({ start, end });
    }
  }
  return mergeIntervals(out);
}

function extractCaseIntervals(row, window) {
  const modelRaw = [];
  const toolRaw = [];
  const turns = Array.isArray(row?.turns) ? row.turns : [];

  for (const turn of turns) {
    const steps = Array.isArray(turn.steps) ? turn.steps : [];
    for (const step of steps) {
      // Real result.json uses step.time.created / step.time.completed.
      const start = parseEpochMs(step.time?.created ?? step.time?.start ?? step.started_at ?? step.created);
      const end = parseEpochMs(step.time?.completed ?? step.time?.end ?? step.ended_at ?? step.completed);
      if (start !== null && end !== null && end > start) {
        modelRaw.push({ start, end });
      }
    }
    const tools = Array.isArray(turn.tools) ? turn.tools : [];
    for (const tool of tools) {
      // Real result.json uses tool.time.start / tool.time.end.
      const start = parseEpochMs(tool.time?.start ?? tool.state?.time?.start ?? tool.started_at ?? tool.startedAt);
      const end = parseEpochMs(tool.time?.end ?? tool.state?.time?.end ?? tool.ended_at ?? tool.endedAt);
      if (start !== null && end !== null && end > start) {
        toolRaw.push({ start, end });
      }
    }
  }

  for (const req of row?.special?.modelRequests ?? []) {
    const start = parseEpochMs(req.started_at ?? req.startedAt);
    const end = parseEpochMs(req.ended_at ?? req.endedAt);
    if (start !== null && end !== null && end > start) modelRaw.push({ start, end });
  }
  for (const tool of row?.special?.toolExecutions ?? []) {
    const start = parseEpochMs(tool.started_at ?? tool.startedAt);
    const end = parseEpochMs(tool.ended_at ?? tool.endedAt);
    if (start !== null && end !== null && end > start) toolRaw.push({ start, end });
  }

  // A recovered turn may include steps that didn't finish until late settlement.
  const modelIntervals = intersectIntervals(mergeIntervals(modelRaw), [window]);
  const toolIntervals = intersectIntervals(mergeIntervals(toolRaw), [window]);
  const overlapIntervals = intersectIntervals(modelIntervals, toolIntervals);
  return { modelIntervals, toolIntervals, overlapIntervals };
}

function resourceScope(row, samples, isolatedCaseIds) {
  if (isolatedCaseIds) return isolatedCaseIds.has(row.case_id) ? 'isolated' : 'desktop';
  if (row.transport === 'local') return 'isolated';
  if (row.transport === 'desktop' || row.desktop_stages?.length) return 'desktop';
  // Historical jobs can have a null transport. A failed spawn must never fall
  // back to attributing the open desktop window to an isolated test.
  if (['BND-SES-03', 'BND-OPS-02'].includes(row.case_id) ||
      row.turns?.some(t => t.source === 'isolated-engine') ||
      samples.some(s => s.trigger === 'isolated-spawn' || s.isolated)) return 'isolated';
  return 'desktop';
}

function summarizeBucket(stageSamples, durationMs, intervalMs, scope) {
  const expected = durationMs > 0 && intervalMs > 0 ? Math.max(1, Math.floor(durationMs / intervalMs)) : 0;
  const count = stageSamples.length;
  const desktop = scope === 'desktop';
  const hasOs = s => Number.isFinite(s[scope]?.residentBytes) || Number.isFinite(s[scope]?.cpuPercent);
  const hasCdp = s => desktop && Number.isFinite(s.cdp?.jsHeapUsedBytes);
  const osSamples = stageSamples.filter(hasOs);
  const cdpSamples = stageSamples.filter(hasCdp);
  const valid = osSamples.length + cdpSamples.filter(s => !hasOs(s)).length;
  // Each record is one attempt even if both channels were skipped. Account
  // for missing timer ticks without counting failures a second time.
  const denominator = Math.max(expected, count);
  const fraction = n => denominator ? Number((n / denominator).toFixed(4)) : null;
  const sufficient = durationMs >= intervalMs && valid > 0;
  const cdpExpected = desktop && stageSamples.some(s => 'cdp' in s || s.cdpSkipped || s.cdpError);
  const partial = osSamples.length < denominator || (cdpExpected && cdpSamples.length < denominator);
  const residents = osSamples.map(s => s[scope].residentBytes).filter(Number.isFinite);
  const cpus = osSamples.map(s => s[scope].cpuPercent).filter(Number.isFinite);
  const heaps = cdpSamples.map(s => s.cdp.jsHeapUsedBytes);
  return {
    status: !sufficient ? 'insufficient_samples' : partial ? 'partial' : 'ok',
    sampleCount: count,
    validSamples: valid,
    osValidSamples: osSamples.length,
    cdpValidSamples: cdpSamples.length,
    durationMs,
    expectedSamples: expected,
    coverage: fraction(valid),
    osCoverage: fraction(osSamples.length),
    cdpCoverage: desktop ? fraction(cdpSamples.length) : null,
    residentPeakBytes: sufficient && residents.length ? Math.max(...residents) : null,
    cpuAvgPercent: sufficient && cpus.length ? Number((cpus.reduce((a, b) => a + b, 0) / cpus.length).toFixed(2)) : null,
    jsHeapPeakBytes: sufficient && heaps.length ? Math.max(...heaps) : null,
  };
}

export function alignResourceSamplesToCases(samples, rows, { intervalMs = 5000, isolatedCaseIds } = {}) {
  const byCase = {};
  for (const row of rows ?? []) {
    if (!row?.case_id) continue;
    const start = parseEpochMs(row.started_at);
    const lateStart = parseEpochMs(row.desktop_transition_guard?.late_started_at);
    const lateEnd = parseEpochMs(row.desktop_transition_guard?.late_ended_at);
    const hasSettlement = lateStart !== null && lateEnd !== null && lateStart >= start && lateEnd > lateStart;
    const recordedEnd = parseEpochMs(row.ended_at);
    const originalEnd = parseEpochMs(row.desktop_transition_guard?.original_ended_at ??
      row.flow_recovery?.original_case?.ended_at ?? row.original_timeout?.ended_at ?? row.interrupted_at);
    const end = hasSettlement ? Math.min(originalEnd ?? recordedEnd ?? lateStart, lateStart) : recordedEnd;
    if (start === null || end === null || end <= start) continue;

    const owned = (samples ?? []).filter(s => s?.caseId === row.case_id && !s.inCooldown &&
      s.trigger !== 'cooldown' && s.phase !== 'cooldown' && Number.isFinite(s.ts));
    const caseSamples = owned.filter(s => s.phase !== 'late-settlement' && s.ts >= start && s.ts <= end);
    const scope = resourceScope(row, caseSamples, isolatedCaseIds);
    const { modelIntervals, toolIntervals, overlapIntervals } = extractCaseIntervals(row, { start, end });

    const buckets = {
      model_request: [],
      tool_execution: [],
      overlap: [],
      unknown: [],
    };

    for (const s of caseSamples) {
      const inModel = inIntervals(s.ts, modelIntervals);
      const inTool = inIntervals(s.ts, toolIntervals);
      if (inModel && inTool) buckets.overlap.push(s);
      else if (inTool) buckets.tool_execution.push(s);
      else if (inModel) buckets.model_request.push(s);
      else buckets.unknown.push(s);
    }

    const totalMs = end - start;
    const overlapMs = totalDurationMs(overlapIntervals);
    const modelOnlyMs = Math.max(0, totalDurationMs(modelIntervals) - overlapMs);
    const toolOnlyMs = Math.max(0, totalDurationMs(toolIntervals) - overlapMs);
    const unknownMs = Math.max(0, totalMs - modelOnlyMs - toolOnlyMs - overlapMs);

    byCase[row.case_id] = {
      scope,
      caseDurationMs: totalMs,
      totalSamples: caseSamples.length,
      note: 'model_request 对应助手步骤时间窗（已扣除与已记录工具的重叠区间），不等同于纯模型服务端推理耗时。',
      stages: {
        model_request: summarizeBucket(buckets.model_request, modelOnlyMs, intervalMs, scope),
        tool_execution: summarizeBucket(buckets.tool_execution, toolOnlyMs, intervalMs, scope),
        overlap: summarizeBucket(buckets.overlap, overlapMs, intervalMs, scope),
        unknown: summarizeBucket(buckets.unknown, unknownMs, intervalMs, scope),
      },
    };
    if (hasSettlement) {
      const late = owned.filter(s => s.phase === 'late-settlement' && s.ts >= lateStart && s.ts <= lateEnd);
      byCase[row.case_id].lateSettlement = summarizeBucket(late, lateEnd - lateStart, intervalMs, scope);
    }
  }
  return byCase;
}
