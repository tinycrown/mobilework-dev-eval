import { createHash } from 'node:crypto';
import { passesStrictCase } from './grade.mjs';

const unique = items => [...new Set(items)];
const routePriority = ['failed', 'blocked', 'precondition-unmet', 'timeout', 'cancelled', 'unverified', 'not-run', 'running', 'planned'];

function lookup(items, requested, kind) {
  return unique(requested).map(id => {
    const item = items.find(candidate => candidate.id === id);
    if (!item) throw Error('未知' + kind + ' ' + id + '。使用 --list 查看可选项。');
    return item;
  });
}

function caseAssignments(chain) {
  return chain.checkpoints.flatMap(checkpoint => checkpoint.caseIds);
}

function validateLayout(modules, chains) {
  const chainIds = new Set(chains.map(chain => chain.id));
  if (chainIds.size !== chains.length || new Set(modules.map(module => module.id)).size !== modules.length) {
    throw Error('模块或链路 ID 重复');
  }
  for (const module of modules) {
    if (!module.chains.length || module.chains.some(id => !chainIds.has(id))) {
      throw Error('模块缺少有效链路 ' + module.id);
    }
  }
  for (const chain of chains) {
    const points = chain.checkpoints;
    if (!chain.version || !points.some(point => point.required !== false) ||
        new Set(points.map(point => point.id)).size !== points.length) {
      throw Error('链路版本或必测检查点无效 ' + chain.id);
    }
    for (const point of points) {
      if (!point.caseIds.length || new Set(point.caseIds).size !== point.caseIds.length ||
          Object.entries(point.checks ?? {}).some(([id, labels]) =>
            !point.caseIds.includes(id) || !labels.length || new Set(labels).size !== labels.length)) {
        throw Error('检查点没有唯一用例与断言 ' + chain.id + '/' + point.id);
      }
    }
  }
}

export function makeValidationPlan({ modules, chains, builtinCases, configured = [], requested = [],
  moduleIds = [], chainIds = [], all = false, localOnly = false }) {
  validateLayout(modules, chains);
  const requestedModules = lookup(modules, moduleIds, '模块');
  lookup(chains, chainIds, '链路');
  const selectedModules = all ? modules : requestedModules;
  const selectedChains = all ? chains : lookup(chains,
    [...selectedModules.flatMap(module => module.chains), ...chainIds], '链路');
  const separatelySelected = unique([...requested, ...(all ? configured : [])]);
  const selection = unique([...selectedChains.flatMap(caseAssignments), ...separatelySelected]);
  if (!selection.length) throw Error('所选模块或链路没有匹配用例');
  const local = new Set(builtinCases.filter(item => item.transport === 'local').map(item => item.case_id));
  const included = localOnly ? selection.filter(id => local.has(id)) : selection;
  const caseIds = [...included.filter(id => local.has(id)), ...included.filter(id => !local.has(id))];
  const deferred = selection.filter(id => !caseIds.includes(id));
  const manifestSha256 = createHash('sha256').update(JSON.stringify({ modules, chains })).digest('hex');
  return {
    all, localOnly, caseIds, deferred, manifestSha256,
    standaloneCaseIds: separatelySelected.filter(id => caseIds.includes(id)),
    modules: selectedModules,
    chains: selectedChains,
  };
}

function verdictOf(items) {
  return routePriority.find(status => items.some(item => item.status === status)) ?? 'passed';
}

function flowVerdictOf(items) {
  if (!items.length) return 'not-run';
  return routePriority.find(status => items.some(item => item.flowStatus === status)) ?? 'completed';
}

function statusWithoutCheck(row) {
  if (['failed', 'precondition-unmet', 'blocked', 'timeout', 'cancelled', 'planned', 'running'].includes(row.status)) {
    return row.status;
  }
  if (row.grading?.business === 'failed' && row.grading.evidence !== 'missing') return 'failed';
  if (passesStrictCase(row)) return 'passed';
  return 'unverified';
}

function assessCase(rows, deferred, checkpoint, caseId) {
  const row = rows.get(caseId);
  const requiredLabels = checkpoint.checks?.[caseId] ?? [];
  if (!row) return {
    caseId, status: 'not-run', flowStatus: 'not-run',
    reason: deferred.has(caseId) ? '本次只运行隔离用例' : '本次运行未取得用例记录',
  };

  const caseStatus = statusWithoutCheck(row);
  const flowStatus = row.status === 'queued' ? 'planned' : row.status ?? 'unverified';
  const result = { caseId, status: caseStatus, result: 'cases/' + caseId + '/result.json',
    flowStatus, reason: row.reason ?? row.blockedReason ?? row.error?.message ?? null, scope: row.special?.scope ?? null };
  if (flowStatus !== 'completed') result.flowReason = result.reason;
  if (!requiredLabels.length || ['planned', 'running'].includes(caseStatus)) {
    return result;
  }

  const observed = [...(row.grading?.checks ?? []), ...(row.grading?.evidenceChecks ?? [])];
  const artifactExists = ['complete', 'partial'].includes(row.grading?.evidence);
  const missingStatus = ['blocked', 'precondition-unmet', 'timeout', 'cancelled'].includes(caseStatus) ? caseStatus : 'unverified';
  result.assertions = requiredLabels.map(label => {
    const matching = observed.filter(check => check.label === label);
    if (matching.length === 1 && artifactExists) {
      const check = matching[0];
      return { ...check, status: check.status === 'unverified' ? missingStatus : check.status };
    }
    return { label, status: missingStatus, detail: result.reason || '缺少唯一的本轮断言或原始收据' };
  });
  result.status = verdictOf(result.assertions);
  const first = result.assertions.find(item => item.status !== 'passed');
  result.reason = first ? (first.detail || first.label) : null;
  return result;
}

export function summarizeValidation(plan, rows) {
  const byId = new Map(rows.map(row => [row.case_id, row]));
  const deferred = new Set(plan.deferred);
  const chains = plan.chains.map(chain => {
    const checkpoints = chain.checkpoints.map(checkpoint => {
      const cases = checkpoint.caseIds.map(caseId => assessCase(byId, deferred, checkpoint, caseId));
      return {
        id: checkpoint.id, title: checkpoint.title, required: checkpoint.required !== false,
        scope: checkpoint.scope ?? null, evidence: checkpoint.evidence ?? null,
        status: verdictOf(cases), flowStatus: flowVerdictOf(cases), cases,
      };
    });
    const mandatory = checkpoints.filter(checkpoint => checkpoint.required);
    const firstUnmet = mandatory.find(checkpoint => checkpoint.status !== 'passed') ?? null;
    const inScope = mandatory.map(point => {
      const cases = point.cases.filter(item => !deferred.has(item.caseId));
      return {...point, cases, status:verdictOf(cases), flowStatus:flowVerdictOf(cases)};
    }).filter(point => point.cases.length);
    const firstUnmetInScope = inScope.find(point => point.status !== 'passed') ?? null;
    return {
      id: chain.id, title: chain.title, version: chain.version, scope: chain.scope ?? null,
      status: verdictOf(mandatory), flowStatus: flowVerdictOf(mandatory),
      scopeStatus: inScope.length ? verdictOf(inScope) : 'not-run',
      scopeFlowStatus: inScope.length ? flowVerdictOf(inScope) : 'not-run',
      scopePassed: inScope.filter(point => point.status === 'passed').length,
      scopeRequired: inScope.length,
      passed: mandatory.filter(checkpoint => checkpoint.status === 'passed').length,
      required: mandatory.length, firstUnmet, firstUnmetInScope,
      firstIncompleteCase: inScope.flatMap(point => point.cases).find(item => item.flowStatus !== 'completed') ?? null,
      checkpoints, optimization: chain.optimization ?? [],
    };
  });
  const byChain = new Map(chains.map(chain => [chain.id, chain]));
  const modules = plan.modules.map(module => {
    const entries = module.chains.map(id => byChain.get(id));
    const selected = entries.filter(chain => chain.scopeRequired).map(chain => ({
      status: chain.scopeStatus, flowStatus: chain.scopeFlowStatus,
    }));
    return { id: module.id, title: module.title, status: verdictOf(entries), flowStatus: flowVerdictOf(entries),
      scopeStatus: selected.length ? verdictOf(selected) : 'not-run',
      scopeFlowStatus: selected.length ? flowVerdictOf(selected) : 'not-run',
      chains: entries.map(chain => ({ id: chain.id, version: chain.version, status: chain.status, flowStatus: chain.flowStatus,
        scopeStatus: chain.scopeStatus, scopeFlowStatus: chain.scopeFlowStatus })),
    };
  });
  const status=verdictOf(chains);
  const selectedChecks=chains.flatMap(chain=>chain.checkpoints.filter(point=>point.required)
    .flatMap(point=>point.cases.filter(item=>!deferred.has(item.caseId))));
  for (const caseId of plan.standaloneCaseIds??[]) {
    const row=byId.get(caseId);
    selectedChecks.push({status:row ? statusWithoutCheck(row) : 'not-run', flowStatus:row?.status ?? 'not-run'});
  }
  const scopeStatus=selectedChecks.length ? verdictOf(selectedChecks) : 'not-run';
  return {
    manifestSha256: plan.manifestSha256, all: plan.all, localOnly: plan.localOnly, deferred: plan.deferred,
    status, scopeStatus, flowStatus: flowVerdictOf(chains), scopeFlowStatus: flowVerdictOf(selectedChecks), modules, chains,
  };
}

export function compareValidation(current, baseline) {
  const previous = baseline.validation;
  const proposed = current.validation;
  const result = { runId: baseline.runId, previousRevision: baseline.product?.commit ?? null,
    currentRevision: current.product?.commit ?? null, previousTrackedDiff: baseline.product?.trackedDiffSha256 ?? null,
    currentTrackedDiff: current.product?.trackedDiffSha256 ?? null,
    comparable: false, reasons: [], transitions: [], timings: [], flowTimings: [], stageTimings: [] };
  const previousChains = Array.isArray(previous?.chains) ? previous.chains : [];
  if (!previousChains.length || baseline.mode !== 'run') result.reasons.push('基线缺少实际运行的模块或链路结果');
  if (previous?.manifestSha256 !== proposed.manifestSha256) result.reasons.push('链路清单指纹变化');
  for (const key of ['dataset_sha256', 'recovery_catalog_sha256', 'builtin_catalog_sha256']) {
    if ((baseline[key] ?? null) !== (current[key] ?? null)) result.reasons.push('用例数据指纹变化 ' + key);
  }
  if (previous && (previous.localOnly !== proposed.localOnly ||
      JSON.stringify(previousChains.map(item => item.id).sort()) !== JSON.stringify(proposed.chains.map(item => item.id).sort()))) {
    result.reasons.push('所选链路或执行范围不同');
  }
  if (JSON.stringify([...(baseline.selected ?? [])].sort()) !== JSON.stringify([...(current.selected ?? [])].sort())) {
    result.reasons.push('本次运行的用例集合不同');
  }
  if (baseline.platform !== current.platform) result.reasons.push('操作系统或架构不同');
  if (result.reasons.length) return result;
  result.comparable = true;

  const before = new Map(previous.chains.map(chain => [chain.id, chain]));
  for (const chain of proposed.chains) {
    const beforeCheckpoints = new Map(before.get(chain.id).checkpoints.map(checkpoint => [checkpoint.id, checkpoint.status]));
    for (const checkpoint of chain.checkpoints) {
      const from = beforeCheckpoints.get(checkpoint.id);
      if (from !== checkpoint.status) result.transitions.push({ chain: chain.id, checkpoint: checkpoint.id, from, to: checkpoint.status });
    }
  }

  const priorCases = new Map((baseline.cases ?? []).map(row => [row.case_id, row]));
  for (const row of current.cases) {
    const prior = priorCases.get(row.case_id);
    if (!Number.isFinite(row.elapsedMs) || !Number.isFinite(prior?.elapsedMs)) continue;
    if ((row.flowStatus ?? row.status) === 'completed' && (prior.flowStatus ?? prior.status) === 'completed') {
      result.flowTimings.push({ caseId:row.case_id, beforeMs:prior.elapsedMs, afterMs:row.elapsedMs,
        deltaMs:row.elapsedMs-prior.elapsedMs });
    }
    if (row.business !== 'passed' || prior?.business !== 'passed' ||
        row.evidence !== 'complete' || prior.evidence !== 'complete') continue;
    result.timings.push({ caseId: row.case_id, beforeMs: prior.elapsedMs, afterMs: row.elapsedMs,
      deltaMs: row.elapsedMs - prior.elapsedMs });
  }
  const beforeMetrics = new Map((baseline.flowMetrics?.cases ?? []).map(item => [item.caseId, item]));
  for (const item of current.flowMetrics?.cases ?? []) {
    const beforeTurns = new Map((beforeMetrics.get(item.caseId)?.turns ?? []).map(turn => [turn.index, turn]));
    for (const turn of item.turns) {
      const old = beforeTurns.get(turn.index);
      if (!old || old.channel !== turn.channel) continue;
      if (turn.channel?.startsWith('desktop') && (!current.target?.rendererBundle ||
          current.target.rendererBundle !== baseline.target?.rendererBundle)) continue;
      for (const [stage, measured] of Object.entries(turn.stages)) {
        const earlier = old.stages?.[stage];
        if (measured.status !== 'measured' || earlier?.status !== 'measured' || measured.source !== earlier.source ||
            !Number.isFinite(measured.durationMs) || !Number.isFinite(earlier.durationMs)) continue;
        result.stageTimings.push({caseId:item.caseId, turn:turn.index, stage, source:measured.source,
          beforeMs:earlier.durationMs, afterMs:measured.durationMs, deltaMs:measured.durationMs-earlier.durationMs});
      }
    }
  }
  return result;
}
