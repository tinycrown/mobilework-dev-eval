import { cleanText } from './storage.mjs';

const labels = {
  completed: '完成', passed: '通过', failed: '失败', blocked: '受阻', 'precondition-unmet': '条件未触发',
  timeout: '超时', cancelled: '中断', unverified: '待核验', 'not-run': '未运行',
  running: '执行中', planned: '待执行', local: '隔离环境', desktop: '真实桌面', mixed: '隔离与桌面',
};

export const flowStageLabels = {
  submitToAccepted: '发送至 HTTP 204',
  submitToFirstVisible: '发送至脚本首次读到正文',
  submitToEngineTerminal: '发送至观测到引擎终态',
  engineTerminalToDesktopReadback: '观测到引擎终态至桌面正文确认',
};

const label = value => labels[value] ?? value ?? '—';
const cell = value => cleanText(value ?? '—').replace(/[|\n\r]/g, ' ').slice(0, 300);

function caseCell(result) {
  return result.result ? '[' + result.caseId + '](' + result.result + ')' : result.caseId;
}

export function renderValidation(validation, comparison) {
  const lines = ['', '## 模块与链路验收', '',
    '链路清单指纹 \`' + validation.manifestSha256 + '\`。必测检查点全部通过才判定验收通过。'];

  lines.push('', '本轮所选用例流程 **'+label(validation.scopeFlowStatus)+'**，结果验收 **'+label(validation.scopeStatus)+'**。');
  if (validation.localOnly) lines.push('', '本轮隔离范围 **'+label(validation.scopeStatus)+
    '**。完整链路 **'+label(validation.status)+'**，真实环境所需用例保留未运行状态。');
  if (validation.modules.length) {
    lines.push('', '| 模块 | 本轮流程 | 本轮结果验收 | 链路 |', '| --- | --- | --- | --- |');
    for (const module of validation.modules) {
      lines.push('| ' + [module.title, label(module.scopeFlowStatus ?? module.flowStatus), label(module.scopeStatus ?? module.status),
        module.chains.map(chain => chain.id).join('、')].map(cell).join(' | ') + ' |');
    }
  }

  for (const chain of validation.chains) {
    lines.push('', '### ' + chain.title + ' · `' + chain.id + '@' + chain.version + '`', '',
      '本轮流程 **' + label(chain.scopeFlowStatus ?? chain.flowStatus) + '**，结果验收 **' +
      label(chain.scopeStatus ?? chain.status) + '**，本轮必测检查点 ' +
      (chain.scopePassed ?? chain.passed) + '/' + (chain.scopeRequired ?? chain.required) + '。');
    if ((chain.scopeRequired ?? chain.required) < chain.required) {
      lines.push('', '全部必测检查点 ' + chain.passed + '/' + chain.required + '。');
    }
    if (chain.scope) lines.push('', '证据范围 ' + cell(label(chain.scope)) + '。');
    const first = validation.localOnly ? chain.firstUnmetInScope : chain.firstUnmet;
    if (first && !['planned','running'].includes(first.status)) {
      const point = first;
      const reason = point.cases.find(item => item.status !== 'passed')?.reason;
      lines.push('', '本轮范围内最早未通过的必测检查点为**' + cell(point.title) + '**（' + label(point.status) + '）' +
        (reason ? '，' + cell(reason) : '') + '。');
    }
    const unfinished = chain.firstIncompleteCase;
    if (unfinished && ['blocked','timeout','failed','cancelled','precondition-unmet'].includes(unfinished.flowStatus)) {
      lines.push('', '流程未完成的首个用例为 ' + caseCell(unfinished) + '（' + label(unfinished.flowStatus) + '）' +
        (unfinished.flowReason ? '，' + cell(unfinished.flowReason) : '') + '。');
    }
    lines.push('', '| 检查点 | 必测 | 范围 | 状态 | 证据用例 |', '| --- | --- | --- | --- | --- |');
    for (const point of chain.checkpoints) {
      const proof = point.cases.map(item => caseCell(item) + ' ' + label(item.status)).join('、');
      lines.push('| ' + [point.title, point.required ? '是' : '补充', label(point.scope), label(point.status)].map(cell).join(' | ') +
        ' | ' + proof + (point.evidence ? '。' + cell(point.evidence) : '') + ' |');
    }
    if (chain.optimization.length) {
      lines.push('', '优化前后可复测的指标');
      for (const item of chain.optimization) {
        lines.push('', '- ' + cell(item.signal) + '。' + cell(item.lever));
      }
    }
  }

  if (comparison) {
    lines.push('', '## 优化前后对照', '',
      '基线运行 \`' + cell(comparison.runId) + '\`。' + label(comparison.comparable ? '可比较' : '基线不可直接比较') + '。');
    const revision = (commit, diff) => (commit?.slice(0, 12) ?? '未知提交') +
      (diff ? '，跟踪文件修改指纹 ' + diff.slice(0, 12) : '');
    lines.push('', '基线工作树 ' + revision(comparison.previousRevision, comparison.previousTrackedDiff) + '。' +
      '本次工作树 ' + revision(comparison.currentRevision, comparison.currentTrackedDiff) + '。');
    if (!comparison.comparable) lines.push('', ...comparison.reasons.map(reason => '- ' + cell(reason)));
    else {
      if (!comparison.transitions.length) lines.push('', '检查点判定与基线一致。');
      for (const step of comparison.transitions) {
        lines.push('', '- \`' + cell(step.chain) + '/' + cell(step.checkpoint) + '\` 从' + label(step.from) + '变为' + label(step.to) + '。');
      }
      if (comparison.timings.length) {
        lines.push('', '| 两轮均通过且证据齐全的用例 | 基线 ms | 本次 ms | 差值 ms |', '| --- | ---: | ---: | ---: |');
        for (const timing of comparison.timings) {
          lines.push('| ' + timing.caseId + ' | ' + timing.beforeMs + ' | ' + timing.afterMs + ' | ' + timing.deltaMs + ' |');
        }
      }
      const verifiedCases = new Set(comparison.timings.map(item => item.caseId));
      const otherFlows = (comparison.flowTimings ?? []).filter(item => !verifiedCases.has(item.caseId));
      if (otherFlows.length) {
        lines.push('', '| 两轮流程均完成的其他用例 | 基线 ms | 本次 ms | 差值 ms |', '| --- | ---: | ---: | ---: |');
        for (const timing of otherFlows) {
          lines.push('| ' + timing.caseId + ' | ' + timing.beforeMs + ' | ' + timing.afterMs + ' | ' + timing.deltaMs + ' |');
        }
      }
      if (comparison.stageTimings?.length) {
        lines.push('', '| 用例 | 回合 | 同来源实测阶段 | 基线 ms | 本次 ms | 差值 ms |',
          '| --- | ---: | --- | ---: | ---: | ---: |');
        for (const timing of comparison.stageTimings) {
          lines.push('| ' + [timing.caseId, timing.turn, flowStageLabels[timing.stage] ?? timing.stage,
            timing.beforeMs, timing.afterMs, timing.deltaMs].map(cell).join(' | ') + ' |');
        }
      }
    }
  }
  return lines;
}
