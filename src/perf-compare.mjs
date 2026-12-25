import { appendFile } from 'node:fs/promises';
import { compactDiagnostics } from './perf-diagnostics.mjs';
import path from 'node:path';

const DESKTOP_LATENCY_STAGES = [
  ['submitToAccepted', '请求受理 P50 (ms)', 'submit_to_204'],
  ['submitToFirstVisible', '脚本首见正文 P50 (ms)', 'submit_to_first_visible'],
  ['submitToEngineTerminal', '引擎终态 P50 (ms)', 'submit_to_engine_terminal'],
  ['engineTerminalToDesktopReadback', '引擎终态至桌面确认 P50 (ms)', 'submit_to_desktop_reply'],
];

function readDesktopStageStats(run, camelKey, legacyKey) {
  const byDesktop = run?.flowMetrics?.byChannel?.desktop?.stages;
  if (byDesktop && byDesktop[camelKey]) return byDesktop[camelKey];
  const flat = run?.flowMetrics?.stages;
  if (flat && (flat[camelKey] || flat[legacyKey])) return flat[camelKey] ?? flat[legacyKey];
  return null;
}

function metricDiff(before, after, { lowerIsBetter = true, reason } = {}) {
  const b = typeof before === 'number' && Number.isFinite(before) ? before : null;
  const a = typeof after === 'number' && Number.isFinite(after) ? after : null;
  if (reason) return { before: b, after: a, delta: null, deltaPct: null, direction: null, notComparableReason: reason };
  if (b === null || a === null) {
    return { before: b, after: a, delta: null, deltaPct: null, direction: null };
  }
  const delta = Number((a - b).toFixed(4));
  const deltaPct = b !== 0 ? Number((((a - b) / Math.abs(b)) * 100).toFixed(2)) : null;
  let direction = 'flat';
  if (delta !== 0) {
    const improved = lowerIsBetter ? delta < 0 : delta > 0;
    direction = improved ? 'improved' : 'regressed';
  }
  return { before: b, after: a, delta, deltaPct, direction };
}

export function buildEnvironmentFingerprint(run) {
  return {
    productVersion: {
      version: run?.product?.version ?? null,
      commit: run?.product?.commit ?? null,
      engine: run?.product?.engine ?? null,
    },
    testEnvironment: {
      platform: run?.platform ?? null,
      rendererBundle: run?.target?.rendererBundle ?? null,
      datasetSha256: run?.dataset_sha256 ?? null,
      selectedCases: [...(run?.selected ?? run?.cases?.map(c => c.case_id) ?? [])].sort(),
      mode: run?.mode ?? null,
      approvalAssist: Boolean(run?.approvalAssist),
      questionMode: run?.questionMode ?? null,
      desktopModel:run?.desktopModel??null,
      observedModels:(run?.desktopDiagnostics?.turns??[]).map(t=>[t.caseId,t.turn,t.model.actual]).filter(x=>x[2].length).sort().map(x=>x.join('/')).join(',') || null,
      promptAdjustments: [...(run?.promptAdjustments ?? [])].sort().join('、'),
      historicalQaWorkspaces: run?.workspaceInventory?.qaCount ?? null,
      perfIntervalMs: run?.performance?.intervalMs ?? null,
      workerProbeMs: run?.workerPerf?.intervalMs ?? null,
      workerKernel: Boolean(run?.workerKernel?.capture?.length),
    },
  };
}

// A stopped batch can omit the remaining case rows altogether. Do not infer
// success from just the intersection with the baseline.
function completion(run) {
  const rows = run.cases ?? [];
  const total = Math.max(run.selected?.length ?? 0, rows.length, run.counts?.total ?? 0);
  const observed = rows.filter(c => (c.flowStatus ?? c.status) === 'completed').length;
  const completed = Math.min(run.counts?.flowCompleted ?? observed, observed);
  return {
    label: completed + '/' + total,
    complete: total > 0 && completed === total && (!run.status || run.status === 'completed'),
  };
}

function missingSamples(run, channel) {
  const p = run.performance;
  if (p?.status === 'failed' || p?.channels?.[channel]?.valid === 0) return true;
  // Batch boundaries and cooldown can have valid samples while the active
  // desktop case itself has none.
  const interactive = (run.cases ?? []).filter(c => c.desktopStages?.length || c.rendererWorkspace);
  const cases = interactive.length ? interactive : (run.cases ?? []);
  return cases.some(c => {
    const scope = p?.cases?.[c.case_id];
    if (!scope) return Boolean(p?.cases && interactive.length);
    return (channel === 'os' ? scope.desktop?.residentBytes : scope.cdp?.jsHeapUsedBytes)?.count === 0;
  });
}

export function compareRuns(current, baseline) {
  if (!current || !baseline) return null;
  const curFp = buildEnvironmentFingerprint(current);
  const baseFp = buildEnvironmentFingerprint(baseline);

  const productVersionDiffs = [];
  for (const key of ['version', 'commit', 'engine']) {
    const b = baseFp.productVersion[key];
    const a = curFp.productVersion[key];
    if (b !== a) productVersionDiffs.push({ field: key, before: b, after: a });
  }

  const environmentDiffs = [];
  for(const field of ['desktopModel','observedModels']){
    const before=baseFp.testEnvironment[field],after=curFp.testEnvironment[field];
    if(before!==after)environmentDiffs.push({field,before,after});
  }
  const changedPrompt=baseFp.testEnvironment.promptAdjustments!==curFp.testEnvironment.promptAdjustments;
  if(changedPrompt) environmentDiffs.push({field:'promptAdjustments',
    before:baseFp.testEnvironment.promptAdjustments||'原题面',after:curFp.testEnvironment.promptAdjustments||'原题面'});
  if (baseFp.testEnvironment.platform !== curFp.testEnvironment.platform) {
    environmentDiffs.push({ field: 'platform', before: baseFp.testEnvironment.platform, after: curFp.testEnvironment.platform });
  }
  if (baseFp.testEnvironment.rendererBundle && curFp.testEnvironment.rendererBundle &&
      baseFp.testEnvironment.rendererBundle !== curFp.testEnvironment.rendererBundle) {
    environmentDiffs.push({ field: 'rendererBundle', before: baseFp.testEnvironment.rendererBundle, after: curFp.testEnvironment.rendererBundle });
  }
  if (baseFp.testEnvironment.datasetSha256 && curFp.testEnvironment.datasetSha256 &&
      baseFp.testEnvironment.datasetSha256 !== curFp.testEnvironment.datasetSha256) {
    environmentDiffs.push({ field: 'datasetSha256', before: baseFp.testEnvironment.datasetSha256, after: curFp.testEnvironment.datasetSha256 });
  }
  if (JSON.stringify(baseFp.testEnvironment.selectedCases) !== JSON.stringify(curFp.testEnvironment.selectedCases)) {
    environmentDiffs.push({
      field: 'selectedCases',
      before: baseFp.testEnvironment.selectedCases.length + ' 题',
      after: curFp.testEnvironment.selectedCases.length + ' 题',
    });
  }
  if (baseFp.testEnvironment.approvalAssist !== curFp.testEnvironment.approvalAssist) {
    environmentDiffs.push({ field: 'approvalAssist', before: baseFp.testEnvironment.approvalAssist, after: curFp.testEnvironment.approvalAssist });
  }
  if (baseFp.testEnvironment.questionMode && curFp.testEnvironment.questionMode &&
      baseFp.testEnvironment.questionMode !== curFp.testEnvironment.questionMode) {
    environmentDiffs.push({ field: 'questionMode', before: baseFp.testEnvironment.questionMode, after: curFp.testEnvironment.questionMode });
  }
  if (baseFp.testEnvironment.perfIntervalMs && curFp.testEnvironment.perfIntervalMs &&
      baseFp.testEnvironment.perfIntervalMs !== curFp.testEnvironment.perfIntervalMs) {
    environmentDiffs.push({ field: 'perfIntervalMs', before: baseFp.testEnvironment.perfIntervalMs, after: curFp.testEnvironment.perfIntervalMs });
  }
  if (Boolean(baseFp.testEnvironment.workerKernel)!==Boolean(curFp.testEnvironment.workerKernel)) {
    environmentDiffs.push({field:'workerKernel',before:Boolean(baseFp.testEnvironment.workerKernel),after:Boolean(curFp.testEnvironment.workerKernel)});
  }
  if ((baseFp.testEnvironment.workerProbeMs??null) !== (curFp.testEnvironment.workerProbeMs??null)) {
    environmentDiffs.push({ field: 'workerProbeMs', before: baseFp.testEnvironment.workerProbeMs, after: curFp.testEnvironment.workerProbeMs });
  }
  const bQa = baseFp.testEnvironment.historicalQaWorkspaces;
  const aQa = curFp.testEnvironment.historicalQaWorkspaces;
  if (typeof bQa === 'number' && typeof aQa === 'number' && Math.abs(aQa - bQa) > 5) {
    environmentDiffs.push({ field: 'historicalQaWorkspaces', before: bQa, after: aQa });
  }

  const baseCompletion = completion(baseline);
  const currentCompletion = completion(current);
  const complete = baseCompletion.complete && currentCompletion.complete;
  if (!complete) {
    environmentDiffs.push({
      field: 'completionStatus', before: baseCompletion.label, after: currentCompletion.label,
    });
  }
  const modelReason=environmentDiffs.some(d=>['desktopModel','observedModels'].includes(d.field))
    ?'指定模型或实际模型记录不同，不能据此判断版本提速':null;
  const differentCases = environmentDiffs.some(d => d.field === 'selectedCases');
  const batchReason = !complete ? '存在未完成用例，不比较性能变化'
    : differentCases ? '用例集合不同' : changedPrompt ? '交付要求发生变化' : modelReason;
  const baseCases = new Map((baseline.cases ?? []).map(c => [c.case_id, c]));
  const perCaseElapsed = [];
  for (const c of current.cases ?? []) {
    const prev = baseCases.get(c.case_id);
    if (!prev) continue;
    const bothCompleted = (prev.flowStatus ?? prev.status) === 'completed' && (c.flowStatus ?? c.status) === 'completed';
    if (!bothCompleted) {
      perCaseElapsed.push({
        caseId: c.case_id,
        before: prev.elapsedMs ?? null,
        after: c.elapsedMs ?? null,
        delta: null,
        deltaPct: null,
        direction: null,
        notComparableReason: '用例未均完成（基线 ' + (prev.flowStatus ?? prev.status) + ' / 当前 ' + (c.flowStatus ?? c.status) + '）',
      });
    } else {
      perCaseElapsed.push({
        caseId: c.case_id,
        ...metricDiff(prev.elapsedMs, c.elapsedMs,{reason:changedPrompt?'交付要求发生变化':modelReason}),
      });
    }
  }
  const samePlatform = baseFp.testEnvironment.platform === curFp.testEnvironment.platform;

  const latency = {};
  for (const [camelKey, , legacyKey] of DESKTOP_LATENCY_STAGES) {
    const bStage = readDesktopStageStats(baseline, camelKey, legacyKey);
    const aStage = readDesktopStageStats(current, camelKey, legacyKey);
    latency[camelKey] = {
      p50Ms: metricDiff(bStage?.p50Ms, aStage?.p50Ms, { reason: batchReason }),
      p95Ms: metricDiff(bStage?.p95Ms, aStage?.p95Ms, { reason: batchReason }),
    };
  }

  const basePerf = baseline.performance?.overall;
  const curPerf = current.performance?.overall;
  const channelReason = channel => batchReason ?? ([current, baseline].some(run => missingSamples(run, channel))
    ? '缺少用例期有效 ' + channel.toUpperCase() + ' 样本' : null);
  const os = { reason: channelReason('os') };
  const cdp = { reason: channelReason('cdp') };
  const resource = {
    samePlatform,
    platformSemantics: {
      before: baseline.performance?.semantics ?? null,
      after: current.performance?.semantics ?? null,
    },
    desktopResidentPeakBytes: metricDiff(basePerf?.desktop?.residentBytes?.max, curPerf?.desktop?.residentBytes?.max, os),
    desktopCpuAvgPercent: metricDiff(basePerf?.desktop?.cpuPercent?.avg, curPerf?.desktop?.cpuPercent?.avg, os),
    jsHeapUsedPeakBytes: metricDiff(basePerf?.cdp?.jsHeapUsedBytes?.max, curPerf?.cdp?.jsHeapUsedBytes?.max, cdp),
    jsHeapUsedDeltaBytes: metricDiff(basePerf?.cdp?.jsHeapUsedBytes?.delta, curPerf?.cdp?.jsHeapUsedBytes?.delta, cdp),
    domNodesPeak: metricDiff(basePerf?.cdp?.domNodes?.max, curPerf?.cdp?.domNodes?.max, cdp),
    jsEventListenersPeak: metricDiff(basePerf?.cdp?.jsEventListeners?.max, curPerf?.cdp?.jsEventListeners?.max, cdp),
    desktopPrivatePeakBytes: metricDiff(basePerf?.desktop?.privateBytes?.max, curPerf?.desktop?.privateBytes?.max,
      samePlatform ? os : { reason: '跨平台私有内存统计口径不同' }),
    desktopHandlesPeak: metricDiff(basePerf?.desktop?.handleCount?.max, curPerf?.desktop?.handleCount?.max,
      samePlatform ? os : { reason: '跨平台句柄与文件描述符口径不同' }),
  };

  const baseEff = baseline.modelEfficiency?.overall;
  const curEff = current.modelEfficiency?.overall;
  const model = { reason: batchReason ?? ([baseEff, curEff].some(e => e?.unresolvedRetryReceipts)
    ? '缺少可核实的首轮引擎回执' : null) };
  const usage = { reason: model.reason ?? ([baseEff, curEff].some(e => e?.usageRecords === 0)
    ? '缺少 Token 用量记录' : null) };
  const modelEfficiency = {
    totalTokens: metricDiff(baseEff?.totalTokens, curEff?.totalTokens, usage),
    uncachedInputTokens: metricDiff(baseEff?.uncachedInputTokens, curEff?.uncachedInputTokens, usage),
    cacheReadShare: metricDiff(baseEff?.cacheReadShare, curEff?.cacheReadShare, { ...usage, lowerIsBetter: false }),
    modelInitiatedTools: metricDiff(baseEff?.tools?.modelInitiated, curEff?.tools?.modelInitiated, model),
    failedTools: metricDiff(baseEff?.tools?.failed, curEff?.tools?.failed, model),
    consecutiveDuplicateErrors: metricDiff(baseEff?.tools?.consecutiveDuplicateErrors, curEff?.tools?.consecutiveDuplicateErrors, model),
  };

  return {
    baselineRunId: baseline.runId,
    currentRunId: current.runId,
    comparable: environmentDiffs.length === 0,
    productVersionDiffs,
    environmentDiffs,
    counts: {
      flowCompleted: metricDiff(baseline.counts?.flowCompleted, current.counts?.flowCompleted, { lowerIsBetter: false }),
      strictPassed: metricDiff(baseline.counts?.strictPassed, current.counts?.strictPassed, { lowerIsBetter: false }),
      businessPassed: metricDiff(baseline.counts?.businessPassed, current.counts?.businessPassed, { lowerIsBetter: false }),
    },
    latency,
    resource,
    modelEfficiency,
    perCaseElapsed,
  };
}

export async function appendPerfHistory(outputDir, run) {
  if (!outputDir || !run?.runId || !run?.ended_at) return null;
  const file = path.join(outputDir, 'perf-history.ndjson');
  const record = {
    ts: run.ended_at,
    diagnostics:compactDiagnostics(run.diagnostics),
    ...(run.suitePlan?{suitePlan:run.suitePlan,environment:run.environment}:{}),
    runId: run.runId,
    mode: run.mode,
    status: run.status,
    platform: run.platform,
    rendererBundle: run.target?.rendererBundle ?? null,
    productVersion: run.product?.version ?? null,
    productCommit: run.product?.commit ?? null,
    selectedCount: run.selected?.length ?? 0,
    historicalQaWorkspaces: run.workspaceInventory?.qaCount ?? null,
    counts: {
      flowCompleted: run.counts?.flowCompleted ?? null,
      strictPassed: run.counts?.strictPassed ?? null,
      businessPassed: run.counts?.businessPassed ?? null,
    },
    latencyP50Ms: {
      submitToAccepted: readDesktopStageStats(run, 'submitToAccepted', 'submit_to_204')?.p50Ms ?? null,
      submitToFirstVisible: readDesktopStageStats(run, 'submitToFirstVisible', 'submit_to_first_visible')?.p50Ms ?? null,
      submitToEngineTerminal: readDesktopStageStats(run, 'submitToEngineTerminal', 'submit_to_engine_terminal')?.p50Ms ?? null,
      engineTerminalToDesktopReadback: readDesktopStageStats(run, 'engineTerminalToDesktopReadback', 'submit_to_desktop_reply')?.p50Ms ?? null,
    },
    performance: run.performance?.status && run.performance.status !== 'disabled' ? {
      status: run.performance.status,
      samples: run.performance.samples,
      businessSamples: run.performance.businessSamples ?? null,
      cooldownSamples: run.performance.cooldownSamples ?? null,
      coverage: run.performance.coverage,
      channels: run.performance.channels ?? null,
      desktopResidentPeakBytes: run.performance.overall?.desktop?.residentBytes?.max ?? null,
      desktopPrivatePeakBytes: run.performance.overall?.desktop?.privateBytes?.max ?? null,
      desktopCpuAvgPercent: run.performance.overall?.desktop?.cpuPercent?.avg ?? null,
      jsHeapUsedPeakBytes: run.performance.overall?.cdp?.jsHeapUsedBytes?.max ?? null,
      jsHeapUsedDeltaBytes: run.performance.overall?.cdp?.jsHeapUsedBytes?.delta ?? null,
      domNodesPeak: run.performance.overall?.cdp?.domNodes?.max ?? null,
    } : null,
    modelEfficiency: run.modelEfficiency?.overall ? {
      unresolvedRetryReceipts: run.modelEfficiency.overall.unresolvedRetryReceipts ?? 0,
      totalTokens: run.modelEfficiency.overall.totalTokens,
      cacheReadShare: run.modelEfficiency.overall.cacheReadShare,
      modelInitiatedTools: run.modelEfficiency.overall.tools?.modelInitiated ?? 0,
      systemGeneratedTools: run.modelEfficiency.overall.tools?.systemGenerated ?? 0,
      failedTools: run.modelEfficiency.overall.tools?.failed ?? 0,
      consecutiveDuplicateErrors: run.modelEfficiency.overall.tools?.consecutiveDuplicateErrors ?? 0,
    } : null,
  };
  try {
    await appendFile(file, JSON.stringify(record) + '\n', 'utf8');
    return file;
  } catch {
    return null;
  }
}

function fmtMiB(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '—';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

function fmtPct(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  return (ratio * 100).toFixed(2) + '%';
}

function fmtDelta(diff, formatter = v => String(v)) {
  if (!diff) return ['—', '—', '—'];
  if (diff.notComparableReason) {
    return [diff.before === null ? '—' : formatter(diff.before), diff.after === null ? '—' : formatter(diff.after), diff.notComparableReason];
  }
  const b = diff.before === null ? '—' : formatter(diff.before);
  const a = diff.after === null ? '—' : formatter(diff.after);
  if (diff.delta === null) return [b, a, '—'];
  const arrow = diff.delta < 0 ? '↓' : diff.delta > 0 ? '↑' : '→';
  const pct = diff.deltaPct !== null ? arrow + Math.abs(diff.deltaPct).toFixed(1) + '%' : arrow + Math.abs(diff.delta);
  return [b, a, pct];
}

export function renderPerfAndCompareMarkdown(result) {
  const lines = [];

  if (result.modelEfficiency?.overall) {
    const eff = result.modelEfficiency.overall;
    lines.push('', '## 模型效率', '');
    lines.push('| 指标 | 数值 | 说明 |', '| --- | ---: | --- |');
    lines.push('| 未缓存输入 Token | ' + eff.uncachedInputTokens + ' | 扣除缓存读取后的输入 |');
    lines.push('| 缓存读取 Token | ' + eff.cacheReadTokens + ' | 命中提示词缓存部分 |');
    lines.push('| 输出 Token | ' + eff.outputTokens + ' | 含推理 Token（' + eff.reasoningTokens + '，不重复累加） |');
    const tokenNote = eff.unresolvedRetryReceipts
      ? '仅统计已核实部分，缺少首轮引擎回执 ' + eff.unresolvedRetryReceipts + ' 份'
      : '含已采集的失败重试与专项模型请求';
    lines.push('| 总 Token | ' + eff.totalTokens + ' | ' + tokenNote + ' |');
    lines.push('| 缓存读取占比 | ' + fmtPct(eff.cacheReadShare) + ' | ' + eff.cacheReadShareNote + ' |');
    lines.push('| 模型主动工具调用 | ' + eff.tools.modelInitiated + ' | 不含系统自动回执 |');
    lines.push('| 系统自动生成工具记录 | ' + eff.tools.systemGenerated + ' | 如 result-file-finalizer |');
    lines.push('| 工具失败 / 连续同错重试 | ' + eff.tools.failed + ' / ' + eff.tools.consecutiveDuplicateErrors + ' | 连续相同工具错误次数 |');
  }

  const perf = result.performance;
  if (perf && perf.status && perf.status !== 'disabled') {
    lines.push('', '## 资源性能（独立采集）', '');
    const ch = perf.channels;
    const chSummary = ch
      ? ' · OS 有效 ' + ch.os.valid + '/' + ch.os.total + '（' + fmtPct(ch.os.coverage) + '）· CDP 有效 ' +
        ch.cdp.valid + '/' + ch.cdp.total + '（' + fmtPct(ch.cdp.coverage) + '）'
      : '';
    lines.push('采集状态：`' + perf.status + '` · 平台：`' + perf.platform + '` · 周期：' + perf.intervalMs +
      ' ms · 总样本：' + perf.samples + '（业务期 ' + (perf.businessSamples ?? perf.samples) +
      '，回落 ' + (perf.cooldownSamples ?? 0) + '，跳过 ' + perf.skipped + '，错误 ' + perf.errors + '）' + chSummary + '。');
    if (perf.file) lines.push('', '原始采样明细见 [resource-samples.ndjson](' + perf.file + ')。');
    const ov = perf.overall;
    if (ov) {
      lines.push('', '| 业务期指标（不含回落） | 起始 | 峰值 | 结束 | 变化 | 平台口径 |', '| --- | ---: | ---: | ---: | ---: | --- |');
      lines.push('| 客户端常驻内存 | ' + fmtMiB(ov.desktop.residentBytes.start) + ' | ' + fmtMiB(ov.desktop.residentBytes.max) +
        ' | ' + fmtMiB(ov.desktop.residentBytes.end) + ' | ' + fmtMiB(ov.desktop.residentBytes.delta) + ' | ' + (perf.semantics?.resident ?? '—') + ' |');
      lines.push('| 客户端私有内存 | ' + fmtMiB(ov.desktop.privateBytes.start) + ' | ' + fmtMiB(ov.desktop.privateBytes.max) +
        ' | ' + fmtMiB(ov.desktop.privateBytes.end) + ' | ' + fmtMiB(ov.desktop.privateBytes.delta) + ' | ' + (perf.semantics?.private ?? '不支持') + ' |');
      lines.push('| 客户端句柄/FD | ' + (ov.desktop.handleCount.start ?? '—') + ' | ' + (ov.desktop.handleCount.max ?? '—') +
        ' | ' + (ov.desktop.handleCount.end ?? '—') + ' | ' + (ov.desktop.handleCount.delta ?? '—') + ' | ' + (perf.semantics?.handles ?? '—') + ' |');
      lines.push('| 客户端 CPU 均值/峰值 | — | ' + (ov.desktop.cpuPercent.max ?? '—') + '% | 均值 ' + (ov.desktop.cpuPercent.avg ?? '—') + '% | — | ' + (perf.semantics?.cpu ?? '—') + ' |');
      lines.push('| 渲染进程 JS 堆 | ' + fmtMiB(ov.cdp.jsHeapUsedBytes.start) + ' | ' + fmtMiB(ov.cdp.jsHeapUsedBytes.max) +
        ' | ' + fmtMiB(ov.cdp.jsHeapUsedBytes.end) + ' | ' + fmtMiB(ov.cdp.jsHeapUsedBytes.delta) + ' | CDP JSHeapUsedSize |');
      lines.push('| DOM 节点数 | ' + (ov.cdp.domNodes.start ?? '—') + ' | ' + (ov.cdp.domNodes.max ?? '—') +
        ' | ' + (ov.cdp.domNodes.end ?? '—') + ' | ' + (ov.cdp.domNodes.delta ?? '—') + ' | CDP Nodes |');
      lines.push('| JS 事件监听器 | ' + (ov.cdp.jsEventListeners.start ?? '—') + ' | ' + (ov.cdp.jsEventListeners.max ?? '—') +
        ' | ' + (ov.cdp.jsEventListeners.end ?? '—') + ' | ' + (ov.cdp.jsEventListeners.delta ?? '—') + ' | CDP JSEventListeners |');
      if (ov.isolated?.sampleCount > 0) {
        lines.push('| 隔离测试进程常驻内存 | ' + fmtMiB(ov.isolated.residentBytes.start) + ' | ' + fmtMiB(ov.isolated.residentBytes.max) +
          ' | ' + fmtMiB(ov.isolated.residentBytes.end) + ' | ' + fmtMiB(ov.isolated.residentBytes.delta) + ' | 隔离进程样本 ' + ov.isolated.sampleCount + ' 条 |');
      }
    }
    if (perf.cooldown?.length) {
      lines.push('', '批次结束后独立回落观测（累计等待 ' + perf.cooldownMs + ' ms，不计入业务执行耗时）：');
      for (const cd of perf.cooldown) {
        lines.push('- +' + cd.offsetSec + 's：客户端常驻 ' + fmtMiB(cd.desktopResidentBytes) +
          '，JS 堆 ' + fmtMiB(cd.jsHeapUsedBytes) + '，DOM ' + (cd.domNodes ?? '—') + '，监听器 ' + (cd.jsEventListeners ?? '—'));
      }
    }
    if (perf.evaluatorOverhead) {
      const eo = perf.evaluatorOverhead;
      lines.push('', '测试器自身开销（独立统计）：Node RSS 峰值 ' + fmtMiB(eo.rssBytes.max) +
        '，单次采样均值 ' + (eo.samplerDurationMs.avg ?? '—') + ' ms（最大 ' + (eo.samplerDurationMs.max ?? '—') + ' ms），采样进程重启 ' + eo.workerRestarts + ' 次。');
    }
  }

  const cmp = result.perfComparison;
  if (cmp) {
    lines.push('', '## 跨版本基线对比', '');
    lines.push('对比基线：`' + cmp.baselineRunId + '` → 当前：`' + cmp.currentRunId + '`');
    if (cmp.productVersionDiffs.length) {
      lines.push('', '被测版本变化：' + cmp.productVersionDiffs.map(d => d.field + '（' + (d.before ?? '—') + ' → ' + (d.after ?? '—') + '）').join('；'));
    }
    if (!cmp.comparable) {
      lines.push('', '⚠️ **测试环境或完成状态不一致，以下差异不可直接归因于代码优化**：' +
        cmp.environmentDiffs.map(d => d.field + '（' + d.before + ' → ' + d.after + '）').join('；'));
    }
    lines.push('', '| 指标 | 基线 | 当前 | 变化 |', '| --- | ---: | ---: | ---: |');
    const rows = [
      ...DESKTOP_LATENCY_STAGES.map(([camelKey, label]) => [label, fmtDelta(cmp.latency[camelKey]?.p50Ms)]),
      ['客户端常驻内存峰值', fmtDelta(cmp.resource.desktopResidentPeakBytes, fmtMiB)],
      ['客户端私有内存峰值', fmtDelta(cmp.resource.desktopPrivatePeakBytes, fmtMiB)],
      ['渲染进程 JS 堆峰值', fmtDelta(cmp.resource.jsHeapUsedPeakBytes, fmtMiB)],
      ['渲染进程 JS 堆净增长', fmtDelta(cmp.resource.jsHeapUsedDeltaBytes, fmtMiB)],
      ['总 Token', fmtDelta(cmp.modelEfficiency.totalTokens)],
      ['缓存读取占比', fmtDelta(cmp.modelEfficiency.cacheReadShare, fmtPct)],
      ['模型主动工具调用', fmtDelta(cmp.modelEfficiency.modelInitiatedTools)],
      ['连续同错重试', fmtDelta(cmp.modelEfficiency.consecutiveDuplicateErrors)],
    ];
    for (const [label, [b, a, d]] of rows) {
      lines.push('| ' + label + ' | ' + b + ' | ' + a + ' | ' + d + ' |');
    }
  }

  return lines;
}
