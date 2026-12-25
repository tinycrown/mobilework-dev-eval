import {desktopDiagnostics,diagnosticsMarkdown} from './desktop-diagnostics.mjs';
import { describeSubmission, deliveryLabels, operationLabels } from './submission-receipt.mjs';
import path from 'node:path';
import { renderWorkerPerf } from './worker-perf.mjs';
import { kernelLines } from './worker-kernel-analysis.mjs';
import { atomicWrite, cleanText, saveJson } from './storage.mjs';
import { renderNetworkReport } from './network-report.mjs';
import { compareValidation, summarizeValidation } from './validation.mjs';
import { flowStageLabels, renderValidation } from './validation-report.mjs';
import { hasApprovalAssist, hasAutoApprovalFailure, hasQuestionAssist, hasQuestionFailure, passesStrictCase } from './grade.mjs';
import { flowStageNames, summarizeFlowMetrics } from './flow-metrics.mjs';
import { summarizeRunModelEfficiencyFromDisk } from './model-efficiency.mjs';
import { buildEnvironmentFingerprint, compareRuns, renderPerfAndCompareMarkdown } from './perf-compare.mjs';
import { compareDiagnostics, renderDiagnostics } from './perf-diagnostics.mjs';

const labels = {
  planned: '已列入计划', queued: '等待执行', running: '执行中', completed: '执行结束', blocked: '受阻',
  'precondition-unmet': '条件未触发',
  failed: '失败', timeout: '超时', cancelled: '中断', passed: '通过', unverified: '待核验',
  complete: '齐全', partial: '部分', missing: '缺失', ready: '已连接', checking: '检查中',
  waiting: '等待读回', confirmed: '已读回', unavailable: '读回受阻', stopped: '达到流程错误上限'
};

const desktopStageLabels = {
  'personal-draft-check': '当前窗口草稿检查',
  'workspace-registration': '登记测试工作区',
  'workspace-lease': '等待工作区租约',
  'draft-route': '进入测试草稿',
  'renderer-workspace': '确认渲染端工作区连接',
  attachments: '核对附件',
  permission: '准备权限',
  editor: '准备输入',
  'submit-action': '点击发送',
  'http-acceptance': 'HTTP 204 受理（自点击）',
  'desktop-user-message': '等待桌面路由与用户消息',
  'engine-and-desktop-reply': '等待引擎终态与桌面正文'
};

function cell(value) { return String(value ?? '—').replace(/[|\n\r]/g, ' ').slice(0,500); }
function routeUnconfirmed(turn) {
  const settlement=turn.desktop_settlement_readback;
  return settlement?.renderer_confirmed===false && settlement.reason==='route-changed';
}

function finalDesktopReadback(turn) {
  if (routeUnconfirmed(turn)) return '切页后未确认';
  const readback=turn.desktop_reply_readback;
  if (readback?.status==='confirmed' && readback.assistant_id && turn.assistant_message_id &&
      readback.assistant_id!==turn.assistant_message_id) return '回复 ID 不一致';
  if (readback?.status) return labels[readback.status] ?? readback.status;
  // 结算时只核对过原轮页面和空闲状态，可能还没有读到最终正文。
  return turn.desktop_settlement_readback?.renderer_confirmed ? '仅确认页面空闲' : '待核验';
}

export function present(row) {
  const turns = row.turns || [];
  const submissions=row.transport==='local' || row.case_id==='FLOW-SESSION-LOOPBACK' ? [] :
    turns.flatMap((turn,i)=>turn.submitted_at || turn.submission_correlation ?
      [row.grading?.submissions?.[i] ?? describeSubmission(row,turn)] : []);
  const tools = Array.isArray(row.special?.toolExecutions) ? row.special.toolExecutions.length :
    turns.reduce((sum, t) => sum + (t.tools?.length || 0), 0);
  const strictPassed=passesStrictCase(row);
  const flowCompleted=row.status==='completed';
  const approvalAssisted=hasApprovalAssist(row);
  const autoApprovalPassed=!hasAutoApprovalFailure(row);
  const questionAssisted=hasQuestionAssist(row);
  const questionFailed=hasQuestionFailure(row);
  const desktopRouteUnconfirmed=turns.some(routeUnconfirmed);
  const business=row.grading?.business ?? 'unverified';
  const businessPassed=business==='passed';
  const evidence=row.grading?.evidence ?? 'missing';
  const approvalAssists=turns.flatMap(turn => (turn.approval_assists ?? []).map(item => ({ turn: turn.index, ...item })));
  const lateApprovals=turns.flatMap(t => (t.late_approvals ?? []).map(a => ({
    turn:t.index, requestId:a.requestId, kind:a.kind, status:a.status, detected_at:a.detected_at,
    elapsed_ms:a.elapsed_ms, auto_failed:Boolean(a.auto_failed), clicked_at:a.clicked_at ?? null,
    reason:a.reason ? cleanText(a.reason) : null,
  })));
  const questions=turns.flatMap(t=>(t.question_events??[]).map(e=>({
    turn:t.index,questionId:e.questionId,callId:e.callID,toolStatus:e.status,
    ...(e.timed_out_at ? {timeoutSource:t.question_timeout?.source,timeoutSeconds:t.question_timeout?.seconds,
      cleanup:t.question_cleanup?.status??'unverified'} : {}),
    selected:e.first_option?.selected, total:e.first_option?.total, status:e.first_option?.status??'observed',
    httpStatus:e.first_option?.http_status, reason:e.first_option?.reason,
    ...(e.protocol_reject?{status:e.protocol_reject.status==='confirmed'?'rejected':e.protocol_reject.status,
      httpStatus:e.protocol_reject.http_status,reason:'取消协议专项，走工作区服务，不计为界面点击'}:{}),
  })));
  const pendingReview=row.grading?.manualReview?.find(item=>item.status==='pending');
  const checkFailure=row.grading?.checks?.find(check=>check.status==='failed')?.label;
  const firstMissing=row.grading?.missing?.[0];
  const firstUnverified=row.grading?.checks?.find(check=>check.status==='unverified')?.label;
  const verificationStatus=business==='failed' ? 'failed' :
    business==='passed' && evidence==='complete' && !pendingReview ? 'passed' : 'unverified';
  let verificationReason=null;
  if (verificationStatus==='failed') verificationReason=checkFailure ?? '业务断言失败';
  if (verificationStatus==='unverified') {
    const reviewReason=pendingReview ? ['待人工复核',pendingReview.label].filter(Boolean).join(' ') : null;
    const official=row.grading?.checks?.find(item=>item.label==='WorkBuddy 官方评分' && item.status==='unverified');
    verificationReason=(official ? [official.label,official.detail].filter(Boolean).join(' · ') : null) ??
      firstMissing ?? reviewReason ?? firstUnverified ??
      (business==='passed' && evidence!=='complete' ? '证据不足' : null);
  }
  const flowDiagnostic=row.error?.message ?? row.blockedReason ?? row.reason ?? null;
  const settlements=turns.filter(t=>t.desktop_submit_state).map(t=>({
    turn:t.index,state:t.desktop_submit_state,productFailure:t.product_failure??null,
    preUiReads:t.pre_ui_engine_reads??0,replyReads:t.engine_reply_reads??0,
    deferredPolls:t.pre_ui_deferred_polls??0,stalledApproval:t.stalled_approval??null,approvalCleanup:t.approval_cleanup??null,
    recoveryActions:t.recovery_actions??[],diagnosticTrace:t.diagnostic_trace??null,
  }));
  const readbacks=turns.filter(turn=>turn.desktop_reply_readback)
    .map(turn=>({turn:turn.index,...turn.desktop_reply_readback,cdpReadTimeouts:turn.cdp_read_timeouts??0}));
  const resends=turns.filter(turn=>turn.desktop_resend).map(turn=>({
    turn:turn.index,originalMessageId:turn.desktop_resend.original_message_id,
    notDispatched:turn.desktop_submit_state==='not-submitted' && turn.desktop_rejection?.code==='DESKTOP_RESEND_NOT_DISPATCHED',
    messageId:turn.messageID,operationId:turn.operationId,promptVerified:Boolean(turn.desktop_resend.prompt_verified_at),
  }));
  const retryError=turns.some(t=>t.retry_recovery?.first_error);
  const completedReason=row.status==='completed' && !strictPassed
    ? checkFailure ?? firstMissing ?? (pendingReview?'待人工复核':null) ??
      (retryError ? '首次引擎请求失败，已跟踪恢复轮' : null) ??
      (approvalAssisted ? '自动审批失败，由审批辅助模式接管点击允许一次' : (!autoApprovalPassed ? '自动审批失败' : null)) ??
      (questionFailed ? '追问自动应答失败、超时或回执未确认' : null)
    : null;
  return {
    case_id: row.case_id, run_id: row.run_id, status: row.status, flowStatus: row.status,
    flowCompleted, autoApprovalPassed, approvalAssisted, questionAssisted, businessPassed, strictPassed,
    ...(desktopRouteUnconfirmed ? { desktopRouteUnconfirmed } : {}),
    business, evidence, verificationStatus, verificationReason, turns: turns.length, tools,
    ...(submissions.length?{submissions}:{}),
    elapsedMs: row.started_at && row.ended_at ? row.ended_at - row.started_at : null,
    started:row.started_at!=null,
    ...(approvalAssists.length ? { approvalAssists } : {}),
    ...(lateApprovals.length ? { lateApprovals } : {}),
    ...(questions.length ? {questions} : {}),
    reason: flowDiagnostic ?? completedReason,
    flowReason: row.status==='completed' ? null : flowDiagnostic,
    ...(row.flow_recovery ? {flowRecovery:row.flow_recovery} : {}),
    ...(row.error?.code ? {errorCode:row.error.code} : {}),
    ...(row.error?.connectionPhase ? {connectionPhase:row.error.connectionPhase} : {}),
    ...(row.grading?.engineBusiness ? {engineBusiness:row.grading.engineBusiness} : {}),
    ...(row.grading?.manualReview?.length ? {manualReview:row.grading.manualReview} : {}),
    ...(row.grading?.observations?.length ? {observations:row.grading.observations} : {}),
    ...(row.reload_readiness ? {reloadReadiness:row.reload_readiness} : {}),
    ...(row.renderer_workspace ? {rendererWorkspace:row.renderer_workspace} : {}),
    scope: row.special?.scope ?? null, transport: row.transport ?? null,
    ...(row.grading?.outsideScope?.length ? { outsideScope: row.grading.outsideScope } : {}),
    ...(row.desktop_failure ? { desktopFailure: row.desktop_failure } : {}),
    ...(row.desktop_recovery ? { desktopRecovery: row.desktop_recovery } : {}),
    ...(row.desktop_post_submit_recovery ? { desktopPostSubmitRecovery: row.desktop_post_submit_recovery } : {}),
    ...(row.desktop_transition_guard ? { desktopTransitionGuard: row.desktop_transition_guard } : {}),
    ...(row.desktop_stages?.length ? { desktopStages: row.desktop_stages } : {}),
    ...(settlements.length ? {desktopSettlements:settlements} : {}),
    ...(readbacks.length ? {desktopReplyReadbacks:readbacks} : {}),
    ...(resends.length ? {desktopResends:resends} : {}),
    modelRequests: Array.isArray(row.special?.modelRequests) ? row.special.modelRequests.length : null,
    result: 'cases/' + row.case_id + '/result.json'
  };
}

function renderStageResources(alignment) {
  const entries = Object.entries(alignment ?? {});
  if (!entries.length) return [];
  const names = {model_request:'助手步骤', tool_execution:'工具执行', overlap:'助手与工具重叠',
    unknown:'未归因', lateSettlement:'补结算'};
  const status = {ok:'已采集', partial:'部分缺测', insufficient_samples:'样本不足'};
  const mib = bytes => Number.isFinite(bytes) ? (bytes / 1048576).toFixed(2) : null;
  const lines = ['', '## 分阶段资源观测', '',
    '按用例 ID 和时间窗关联采样。助手步骤已扣除与工具重叠的时间。隔离用例只统计隔离进程，补结算单列，回落期剔除。', '',
    '| 用例 | 进程范围 | 阶段 | 时长 ms | 采样条数 | OS 有效 | CDP 有效 | 常驻峰值 MiB | CPU 均值 % | JS 堆峰值 MiB | 状态 |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |'];
  for (const [id, item] of entries) {
    const isolated = item.scope === 'isolated';
    for (const [key, name] of Object.entries(names)) {
      const bucket = key === 'lateSettlement' ? item.lateSettlement : item.stages?.[key];
      if (!bucket || (!bucket.durationMs && !bucket.sampleCount)) continue;
      lines.push('| ' + [id, isolated ? '隔离' : '桌面', name, bucket.durationMs, bucket.sampleCount,
        bucket.osValidSamples, isolated ? '不适用' : bucket.cdpValidSamples,
        mib(bucket.residentPeakBytes), bucket.cpuAvgPercent, mib(bucket.jsHeapPeakBytes),
        status[bucket.status] ?? bucket.status].map(cell).join(' | ') + ' |');
    }
  }
  return lines;
}

export async function writeReport(dir, state, rows, {plan, baseline}={}) {
  const cases = rows.map(present);
  const flowCompleted=cases.filter(c=>c.flowStatus==='completed').length;
  const flowMetrics = summarizeFlowMetrics(rows);
  const modelEfficiency = await summarizeRunModelEfficiencyFromDisk(rows, dir);
  const submissions=cases.flatMap(c=>c.submissions??[]);
  const result = {...state, cases, flowMetrics, modelEfficiency, desktopDiagnostics:desktopDiagnostics(rows,state.product,state.modelStreams), counts: {
    submissionTurns:submissions.length,
    deliveryConfirmed:submissions.filter(s=>s.delivery==='confirmed').length,
    reattached:submissions.filter(s=>s.delivery==='reattached').length,
    notDispatched:submissions.filter(s=>s.delivery==='not-dispatched').length,
    operationIdConfirmed:submissions.filter(s=>s.operation==='valid').length,
    operationIdAbsent:submissions.filter(s=>s.operation==='absent').length,
    total: cases.length, completed:flowCompleted, flowCompleted,
    verificationPassed: cases.filter(c=>c.verificationStatus==='passed').length,
    verificationFailed: cases.filter(c=>c.verificationStatus==='failed').length,
    verificationUnverified: cases.filter(c=>c.verificationStatus==='unverified').length,
    passed: cases.filter(c => c.status === 'completed' && c.business === 'passed').length,
    businessPassed: cases.filter(c => c.businessPassed).length,
    autoApprovalPassed: cases.filter(c => c.autoApprovalPassed).length,
    autoApprovalFailed: cases.filter(c => !c.autoApprovalPassed).length,
    approvalAssisted: cases.filter(c => c.approvalAssisted).length,
    questionAssisted: cases.filter(c => c.questionAssisted).length,
    strictPassed: cases.filter(c=>c.strictPassed).length,
    enginePassed: cases.filter(c=>c.engineBusiness==='passed').length,
    engineFailed: cases.filter(c=>c.engineBusiness==='failed').length,
    desktopReadbackIssues:cases.filter(c=>c.desktopReplyReadbacks?.some(item=>['timeout','unavailable'].includes(item.status))).length,
    desktopRouteUnconfirmed:cases.filter(c=>c.desktopRouteUnconfirmed).length,
    manualReviewPending: cases.filter(c => c.manualReview?.some(item=>item.status==='pending')).length,
    evidenceComplete: cases.filter(c => c.evidence === 'complete').length,
    businessFailed: cases.filter(c => c.business === 'failed').length,
    blocked: cases.filter(c => c.status === 'blocked').length,
    preconditionUnmet: cases.filter(c => c.status === 'precondition-unmet').length,
    cancelledBeforeStart:cases.filter(c=>c.status==='cancelled' && !c.started).length,
  }};
  result.environmentFingerprint = buildEnvironmentFingerprint(result);
  if (plan) {
    result.validation = summarizeValidation(plan, rows);
    if (baseline && state.ended_at) result.comparison = compareValidation(result, baseline);
  }
  if (baseline && state.ended_at) {
    result.perfComparison = compareRuns(result, baseline);
    if(result.diagnostics){
      const reasons=result.perfComparison.environmentDiffs.map(x=>x.field);
      result.diagnostics.comparison={baselineRunId:baseline.runId,...compareDiagnostics(result.diagnostics,baseline.diagnostics,{reasons})};
    }
  }
  await saveJson(path.join(dir, 'run.json'), result);
  const lines = ['# Dev 客户端自动化测试', '', '执行编号 ' + state.runId,
    '', '模式 ' + state.mode + '，当前状态 ' + (labels[state.status] ?? state.status)];
  if (state.mode==='run' && state.exitGate) {
    lines.push('', state.exitGate==='strict' ? '退出码同时检查流程完成和严格验收。' : '退出码按流程完成状态判断。');
  }
  if (state.approvalAssist) {
    lines.push('', '已启用审批辅助模式（--approval-assist）：完全访问模式下若自动审批超时退回手工，脚本在通过安全门禁后仅代点一次「允许一次」以继续采集后续链路；但自动审批失败仍独立记录，且该用例 strictPassed 强制为 false。');
  }
  const cleanups = [state.workspaceCleanup,...(state.workspaceCleanupHistory ?? [])]
    .filter(entry => entry && !['none','unsupported','skipped-noninteractive','skipped-by-flag','kept'].includes(entry.action));
  if (cleanups.length) {
    const actions = {cleaned:'完成',partial:'部分完成','list-failed':'读取失败','remove-failed':'移除失败',
      unverified:'未确认',protected:'已保护','target-changed':'身份或服务变化'};
    lines.push('', '### QA 工作区登记清理', '',
      '| 时点 | 状态 | 确认移除 | 失败 | 未确认 | 受保护 |', '|---|---|---:|---:|---:|---:|');
    for (const entry of cleanups) {
      const when = entry.completedDesktopCount ? '完成 '+entry.completedDesktopCount+' 道桌面题后' : '启动前';
      const counts = [entry.removed,entry.failed,entry.unverified,entry.protectedCount].map(n => n ?? '—');
      lines.push('| '+[when,actions[entry.action] ?? entry.action,...counts].join(' | ')+' |');
    }
    lines.push('');
  }
  if (state.cleanupSseError) lines.push('',state.cleanupSseError);
  const observations=cleanups.flatMap(entry=>(entry.sse??[]).map(item=>({entry,item})));
  if (observations.length) {
    lines.push('', '### 周期清理后的工作区事件流', '',
      '只统计本批已确认移除登记、返回 HTTP 200 的工作区 GET 事件流。数量来自 CDP，连接归还以 NetLog 的 SOCKET_IN_USE 结束事件为准。清理前已归还的连接不计入清理收益。未观测到流或采集不完整时保留未知。', '',
      '| 完成题数 | 工作区 | 清理前 → 核验后 → 观测结束 | 核验后新建 | 连接 ID | 连接占用 | 相对清理请求的归还时间（ms） | 后续观测 |',
      '|---:|---|---|---:|---|---|---:|---:|');
    for (const {entry,item} of observations) {
      const counts=[item.before,item.after,item.atStop].map(n=>n??'—').join(' → ');
      const slots={released:'清理后已归还','released-before-cleanup':'清理前已归还','held-at-stop':'观测结束仍占用',unknown:'未知'};
      const streams=[...(item.previousStreams??[]),...item.streams];
      lines.push('| '+[entry.completedDesktopCount,item.workspaceId,counts,item.reopened,
        streams.map(r=>r.connectionId??'—').join('、')||'—',slots[item.state],
        streams.map(r=>r.slot!=='released'?'—':r.releaseBeforeDeleteMs!=null?'提前 '+r.releaseBeforeDeleteMs:'之后 '+r.releaseFromDeleteMs).join('、')||'—',
        (item.observedMs/1000).toFixed(1)+' 秒'].join(' | ')+' |');
    }
    lines.push('');
  }
  if (state.target?.rendererBundle === 'compiled') lines.push('', '使用编译后的客户端前端。');
  if (state.promptAdjustments?.length) lines.push('', '补充交付要求 · '+state.promptAdjustments.join('、'));
  if (state.target?.rendererBundle === 'vite-dev') lines.push('', '使用 Vite 开发前端。');
  if (state.error) lines.push('', '运行诊断：' + cleanText(state.error.message));
  if (state.product?.runtimeBindingError) {
    lines.push('', '运行目录诊断：'+cleanText(state.product.runtimeBindingError));
  }
  for (const warn of state.preflightWarnings ?? []) {
    lines.push('', '⚠️ ' + cleanText(warn.message));
  }
  if (state.desktopTransitionGuard) {
    const {blockingCaseId, reason} = state.desktopTransitionGuard;
    lines.push('', '桌面批次停在 ' + cell(blockingCaseId) + '。上一题提交状态待确认（' + cell(reason) + '）。');
  }
  if (state.desktopCircuit) {
    const {caseIds,reason,cancelledBeforeStart}=state.desktopCircuit;
    lines.push('', '⚠️ '+caseIds.join('、')+' 连续出现相同桌面异常（'+reason+'），已停止后续 '+cancelledBeforeStart+' 条桌面用例。未发题的用例单列为未启动。');
  }
  if (state.flowErrorStop) {
    const {limit,errors,cancelledBeforeStart}=state.flowErrorStop;
    lines.push('', '流程错误上限 '+limit+'。触发用例 '+errors.map(item=>cell(item.caseId)).join('、')+
      '，后续 '+cancelledBeforeStart+' 条停止启动。');
  }
  if (state.captureError) lines.push('', '采集诊断：' + cleanText(state.captureError.message));
  if (state.capture) {
    const stats=state.capture;
    const diag=stats.clientDiagnostics;
    if (diag?.recorded) lines.push('', '[客户端连接诊断](client-diagnostics.ndjson) 共 '+diag.recorded+' 条，按 CDP、主进程和渲染日志分源记录，同一事件可能由多个来源观测。');
    if (diag && !diag.profileBound && state.product?.runtimeBindingError) lines.push('', '未绑定客户端运行目录，无法读取客户端文件日志。');
    const events=Object.values(stats.events ?? {}).reduce((a,b)=>a+b,0);
    lines.push('', '已记录 '+events+' 条采集事件，检测到 '+stats.observedErrors+' 次错误。见 [采集统计](capture-stats.json)。');
    if(stats.requestOutcomes){
      const {httpFailures,networkFailures,canceled,canceledAfter204}=stats.requestOutcomes;
      lines.push('', '按用例关联的请求去重后，HTTP 失败 '+httpFailures+' 次，网络失败 '+networkFailures+
        ' 次。另有取消 '+canceled+' 次，其中 '+canceledAfter204+' 次已收到 204。');
    }
    if(events) lines.push('', '按 caseId、sessionId 或 requestId 查阅 [事件时间线](events.ndjson)。');
    if(stats.events?.backend) lines.push('', '本题关联的 [后台记录](backend.ndjson)。');
  }
  lines.push('', '共 ' + cases.length + ' 条用例，流程完成 ' + result.counts.flowCompleted +
    ' 条。结果验收通过 ' + result.counts.verificationPassed + ' 条，失败 ' + result.counts.verificationFailed +
    ' 条，待核验 ' + result.counts.verificationUnverified + ' 条。严格通过 ' + result.counts.strictPassed +
    ' 条，证据齐全 ' + result.counts.evidenceComplete + ' 条（按各用例实际范围）。受阻 ' +
    result.counts.blocked + ' 条，条件未触发 ' + result.counts.preconditionUnmet + ' 条，未启动即中断 ' +
    result.counts.cancelledBeforeStart + ' 条。',
    '', '独立指标：业务通过 ' + result.counts.businessPassed + ' 条，自动审批正常 ' + result.counts.autoApprovalPassed +
    ' 条（失败 ' + result.counts.autoApprovalFailed + ' 条，其中审批辅助接管 ' + result.counts.approvalAssisted +
    ' 条），追问自动首项 ' + result.counts.questionAssisted + ' 条。',
    '', '桌面读回超时或受阻 ' + result.counts.desktopReadbackIssues + ' 条，切页后桌面未确认 ' +
    result.counts.desktopRouteUnconfirmed + ' 条。两项按用例分别统计，可能重叠。',
    '', '| 用例 | 流程状态 | 流程原因 | 结果验收 | 验收原因 | 业务 | 引擎独立核验 | 证据 | 轮数 | 工具调用 | 耗时 ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |');
  for (const c of cases) {
    const trace=state.capture?.traceIndexes?.includes(c.case_id) ? ' · [标识](cases/'+c.case_id+'/trace-index.json)' : '';
    lines.push('| [' + c.case_id + '](' + c.result + ')'+trace+' | ' + [labels[c.flowStatus] ?? c.flowStatus,
      c.flowReason ? cleanText(c.flowReason) : null, labels[c.verificationStatus] ?? c.verificationStatus,
      c.verificationReason ? cleanText(c.verificationReason) : null, labels[c.business] ?? c.business,
      labels[c.engineBusiness] ?? c.engineBusiness,labels[c.evidence] ?? c.evidence,c.turns,c.tools,c.elapsedMs].map(cell).join(' | ') + ' |');
  }
  const questionCases=cases.filter(c=>c.questions?.length);
  if (questionCases.length) {
    const statuses={observed:'仅观测',waiting:'等待操作',manual:'转人工',submitted:'已点提交',confirmed:'已核实首项',
      unconfirmed:'未确认',ambiguous:'回执冲突',failed:'应答核验失败',rejected:'已核实拒绝',accepted:'拒绝已受理'};
    lines.push('', '## 桌面追问', '',
      '选项序号从 1 开始。自动选择只有在本轮答案匹配、HTTP 200 且原工具完成后才记为已核实。业务结果仍由用例断言判定。', '',
      '| 用例 | 回合 | 追问 ID 或调用 ID | 各题选项序号 | HTTP | 工具 | 自动应答 | 备注 |',
      '| --- | ---: | --- | --- | --- | --- | --- | --- |');
    for (const c of questionCases) for (const q of c.questions) {
      lines.push('| ['+c.case_id+']('+c.result+') | '+[q.turn,q.questionId??q.callId,q.selected?.join('、')||null,
        q.httpStatus,labels[q.toolStatus]??q.toolStatus,q.timeoutSource==='case' ? '等待追问时用例到期' :
          q.timeoutSeconds ? '追问超时 '+q.timeoutSeconds+' 秒' : statuses[q.status]??q.status,
        q.cleanup ? (q.cleanup==='confirmed'?'原轮已中止并清卡':q.cleanup==='settled-late'?'稍后确认原轮结束并清卡':'未确认清卡，须核对原轮') : q.reason].map(cell).join(' | ')+' |');
    }
  }
  const observedCases=cases.filter(c=>c.observations?.length);
  if (observedCases.length) {
    lines.push('', '## 子任务回传与评分路径', '',
      '以下检查独立记录回传和文件位置。审批决策、流程状态和官方评分按原规则保留。', '',
      '| 用例 | 观测项 | 结果 | 证据说明 |', '| --- | --- | --- | --- |');
    for (const c of observedCases) for (const item of c.observations) {
      lines.push('| ['+c.case_id+']('+c.result+') | '+[item.code,labels[item.status],item.detail].map(cell).join(' | ')+' |');
    }
  }
  const lateApprovalCases=cases.filter(c=>c.lateApprovals?.length);
  if (lateApprovalCases.length) {
    const statuses={observed:'仅观测', clicked:'已点击', 'not-assisted':'未接管',
      unconfirmed:'点击未确认', stopped:'已中止并清卡'};
    lines.push('', '## 补结算期间的审批', '',
      '按原回合记录审批。发现到最后一次观察的间隔单独列出，接管点击不等同于 HTTP 回执。', '',
      '| 用例 | 回合 | 审批 ID | 类型 | 发现时间 UTC | 已观察 ms | 自动失败证据 | 状态 | 原因 |',
      '| --- | ---: | --- | --- | --- | ---: | --- | --- | --- |');
    for (const c of lateApprovalCases) for (const a of c.lateApprovals) {
      const detected = a.detected_at == null ? null : new Date(a.detected_at);
      const timestamp = Number.isFinite(detected?.getTime()) ? detected.toISOString() : null;
      lines.push('| ' + [c.case_id, a.turn, a.requestId, a.kind, timestamp, a.elapsed_ms,
        a.auto_failed ? '有' : '未观察到', statuses[a.status] ?? a.status, a.reason].map(cell).join(' | ') + ' |');
    }
  }
  const assistedCases=cases.filter(c=>c.approvalAssists?.length);
  if (assistedCases.length) {
    lines.push('', '## 审批辅助接管', '',
      '以下用例在完全访问模式下自动审批失败并由 `--approval-assist` 对每个失败审批仅接管一次；产品自动审批缺陷已保留，对应 strictPassed 为 false。', '',
      '| 用例 | 回合 | 审批 ID | 工具 / 权限 | 触发原因 | 接管结果 | 流程完成 | 业务结果 | 严格验收 |',
      '| --- | ---: | --- | --- | --- | --- | --- | --- | --- |');
    for (const c of assistedCases) {
      for (const a of c.approvalAssists) {
        lines.push('| ' + [c.case_id, a.turn, a.requestId,
          [a.tool, a.permission].filter(Boolean).join(' / ') || null,
          a.triggerReason, a.clickStatus,
          c.flowCompleted ? '是' : '否', labels[c.business] ?? c.business,
          c.strictPassed ? '通过' : '不通过'].map(cell).join(' | ') + ' |');
      }
    }
  }
  const lateFlowCases=cases.filter(c=>c.flowRecovery);
  if (lateFlowCases.length) {
    lines.push('', '## 截止后的流程确认', '',
      '| 用例 | 回合 | 原执行状态 | 原执行原因 | 补读结果 | 超时到确认 ms |',
      '| --- | ---: | --- | --- | --- | ---: |');
    for (const {case_id,flowRecovery} of lateFlowCases) {
      const original=flowRecovery.original_case ?? flowRecovery.original_turn;
      const originalReason=original?.error?.message ?? original?.reason;
      lines.push('| ' + [case_id,flowRecovery.turnIndex,labels[original?.status] ?? original?.status,
        originalReason ? cleanText(originalReason) : null,labels[flowRecovery.status] ?? flowRecovery.status,
        flowRecovery.elapsed_ms].map(cell).join(' | ') + ' |');
    }
  }
  const engineCases=cases.filter(c=>c.engineBusiness);
  if(engineCases.length){
    lines.push('', '## 引擎和产物独立核验', '',
      '引擎独立通过 '+result.counts.enginePassed+' 条，失败 '+result.counts.engineFailed+' 条。');
    for(const row of rows.filter(item=>item.grading?.engineBusiness)) {
      const checks=row.grading.engineChecks??[];
      const receipts=(row.turns??[]).map(turn=>turn.engine_receipt)
        .filter(file=>/^turns\/[0-9]+-engine\.json$/.test(file??''))
        .map(file=>'[引擎回执](cases/'+row.case_id+'/'+file+')');
      lines.push('', '- ['+row.case_id+'](cases/'+row.case_id+'/result.json) '+
        (labels[row.grading.engineBusiness]??row.grading.engineBusiness)+'，通过 '+
        checks.filter(item=>item.status==='passed').length+'/'+checks.length+' 项。'+
        (receipts.length?' '+receipts.join(' · '):''));
      for (const check of checks.filter(item=>item.status!=='passed')) {
        lines.push('  - '+cell(check.label)+'（'+(labels[check.status]??check.status)+'）');
      }
    }
  }
  const manualCases=cases.filter(c=>c.manualReview?.some(item=>item.status==='pending'));
  if (manualCases.length) {
    lines.push('', '## 待人工复核', '', '上表的业务列记录机器判定。以下开放文本复核仍待完成。');
    for (const item of manualCases) {
      for (const review of item.manualReview.filter(entry=>entry.status==='pending')) {
        lines.push('- ['+item.case_id+']('+item.result+') '+cell(review.label)+'（'+cell(review.artifact)+'）');
      }
    }
  }
  const desktopCases = cases.filter(c => c.desktopStages);
  if (desktopCases.length) {
    lines.push('', '## 桌面阶段计时', '',
      '| 用例 | 阶段 | 状态 | 耗时 ms |',
      '| --- | --- | --- | ---: |');
    for (const {case_id, desktopStages} of desktopCases) {
      for (const stage of desktopStages) {
        lines.push('| ' + [case_id, desktopStageLabels[stage.name] ?? stage.name,
          stage.status === 'completed' ? '已完成' : labels[stage.status] ?? stage.status,
          stage.elapsed_ms].map(cell).join(' | ') + ' |');
      }
    }
  }
  for(const row of rows.filter(item=>item.approval_grace)){
    lines.push('',row.case_id+' 在默认时限临近时启动了审批子任务，追加一次 '+row.approval_grace.seconds+' 秒等待窗口。');
  }
  const engineRetries=rows.flatMap(row=>(row.turns??[]).filter(t=>t.retry_recovery).map(t=>({id:row.case_id,t})));
  if(engineRetries.length){
    lines.push('', '## 引擎恢复轮', '',
      '| 用例 | 轮次 | 原提交消息 | 原始 HTTP | 恢复消息 | 恢复状态 | 首次错误 |',
      '| --- | ---: | --- | --- | --- | --- | --- |');
    for(const {id,t} of engineRetries){
      const r=t.retry_recovery;
      lines.push('| '+[id,t.index,r.first_message_id,t.submission_http_status??'待核验',r.recovery_message_id??'—',
        r.status,r.first_error?.data?.metadata?.code??r.first_error?.name??'—'].map(cell).join(' | ')+' |');
    }
  }
  const resendCases=cases.filter(c=>c.desktopResends);
  if(resendCases.length){
    lines.push('', '## 续问重发', '',
      '| 用例 | 轮次 | 原消息 ID | 重发消息 ID | 重发回执 | 原题正文核对 |',
      '| --- | ---: | --- | --- | --- | --- |');
    for(const item of resendCases){
      for(const retry of item.desktopResends){
        lines.push('| '+[item.case_id,retry.turn,retry.originalMessageId,retry.messageId,
          retry.notDispatched?'重发未派发':retry.operationId?'已采到':'待核验',retry.notDispatched?'不适用':retry.promptVerified?'已核对':'待核验'].map(cell).join(' | ')+' |');
      }
    }
  }
  const recoveredCases = cases.flatMap(c => [
    {caseId:c.case_id,recovery:c.desktopRecovery},
    {caseId:c.case_id,recovery:c.desktopPostSubmitRecovery},
  ]).filter(item=>item.recovery);
  if (recoveredCases.length) {
    lines.push('', '## 桌面连接恢复', '',
      '| 用例 | 发生阶段 | 首次错误 | 恢复结果 | 恢复诊断 |',
      '| --- | --- | --- | --- | --- |');
    for (const {caseId,recovery} of recoveredCases) {
      lines.push('| ' + [caseId, desktopStageLabels[recovery.stage] ?? recovery.stage, recovery.initial_code,
        recovery.status === 'recovered' ? '已重新连接' : labels[recovery.status] ?? recovery.status,
        recovery.error?.message ?? ''].map(cell).join(' | ') + ' |');
    }
  }
  const readbackCases=cases.filter(c=>c.desktopReplyReadbacks);
  if (readbackCases.length) {
    lines.push('', '## 引擎结束后的桌面正文读回', '',
      '| 用例 | 回合 | 结果 | 读回时限 | 回合 CDP 读取超时 | 原因 |',
      '| --- | ---: | --- | ---: | ---: | --- |');
    for (const item of readbackCases) {
      for (const readback of item.desktopReplyReadbacks) {
        const budget=readback.uses_case_deadline ? '用例截止，检查点 '+readback.checkpoint_ms+' ms' :
          Number.isFinite(readback.budget_ms) ? readback.budget_ms+' ms' : null;
        lines.push('| '+[item.case_id,readback.turn,labels[readback.status]??readback.status,budget,
          readback.cdpReadTimeouts,readback.reason??(readback.deferred_at?'超过检查点后继续核对原轮':null)].map(cell).join(' | ')+' |');
      }
    }
  }
  lines.push(...diagnosticsMarkdown(result,cell));
  const desktopTurns = rows
    .filter(row => row.transport !== 'local' && row.case_id !== 'FLOW-SESSION-LOOPBACK')
    .flatMap(row => (row.turns ?? [])
      .filter(turn => turn.submission_correlation || turn.submitted_at)
      .map(turn => ({ caseId: row.case_id, turn,
        info:row.grading?.submissions?.[row.turns.indexOf(turn)] ?? describeSubmission(row,turn) })));
  if (desktopTurns.length) {
    const counts=result.counts;
    lines.push('', '## 提交回执统计', '',
      '共 '+counts.submissionTurns+' 轮，原消息已投递 '+counts.deliveryConfirmed+' 轮，接回原轮 '+counts.reattached+
      ' 轮，未确认新投递 '+counts.notDispatched+' 轮。有效响应操作 ID '+counts.operationIdConfirmed+
      ' 轮，响应未返回操作 ID '+counts.operationIdAbsent+' 轮。投递核对和操作 ID 严格验收分别统计。','',
      '## 桌面回合观测','',
      '| 用例 | 回合 | HTTP 响应 | 响应操作 ID | 引擎用户消息 | 引擎终态 | 桌面会话路由 | 桌面用户消息 | 脚本首见正文 | CDP 读取超时 | 请求模型 | 客户端拦截 | 桌面最终正文确认 | 投递核对 | 恢复状态 |',
      '| --- | ---: | --- | --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- |');
    const observed = at => at ? '已观察' : '待核验';
    for (const { caseId, turn, info } of desktopTurns) {
      const receipt = turn.submission_http_status === 204 && turn.submission_late_receipt_at ? '204（迟到回填）' : turn.submission_http_status;
      const direct=turn.submit_channel==='desktop-loopback-engine';
      const desktopOnly=at=>direct ? '—（直连引擎）' : observed(at);
      lines.push('| ' + [caseId, turn.index, receipt ?? '待核验',
        info.operation==='unobserved' && !turn.operation_header ? '待核验' : operationLabels[info.operation],
        observed(turn.engine_user_message_verified_at??turn.engine_user_message_observed_at),
        turn.product_failure ? '已确认请求失败' : turn.desktop_settlement_readback ? '已补读终态' : observed(turn.engine_terminal_verified_at??turn.engine_terminal_observed_at),
        desktopOnly(turn.desktop_session_route_observed_at),
        desktopOnly(turn.desktop_user_message_observed_at), desktopOnly(turn.first_visible_observed_at),
        direct ? null : turn.cdp_read_timeouts ?? 0,
        turn.requested_model ? turn.requested_model.providerID + '/' + turn.requested_model.modelID : '待核验',
        turn.desktop_rejection?.code ?? '',
        direct ? '—（直连引擎）' : finalDesktopReadback(turn),deliveryLabels[info.delivery],info.recovery??'—'].map(cell).join(' | ') + ' |');
    }
  }
  const firstSendTurns = desktopTurns.filter(({turn})=>turn.desktop_submit_state);
  if (firstSendTurns.length) {
    lines.push('', '## 原轮结算与恢复', '',
      '| 用例 | 回合 | 结算 | 引擎读取次数（桌面确认前 / 回复阶段） | 原轮恢复请求与 HTTP 状态 | 产品失败证据 | 诊断追踪 ID |',
      '| --- | ---: | --- | ---: | --- | --- | --- |');
    for(const {caseId,turn} of firstSendTurns){
      const failure=turn.product_failure;
      const settled=turn.desktop_submit_state==='settled';
      const outcome=failure?'已结算，产品失败':turn.question_cleanup?.status==='confirmed'?'追问超时，已确认中止':
        turn.approval_cleanup?.status==='confirmed'?'审批挂起，已确认中止':
        settled && routeUnconfirmed(turn)?'仅引擎已结算':
        settled?'已结算':turn.desktop_submit_state==='not-submitted'?'未提交':'待确认';
      const actions=(turn.recovery_actions??[]).map(x=>x.action+' '+(x.httpStatus??'待回执')).join(' → ');
      const replies=turn.stalled_approval?.replies?.map(x=>(turn.stalled_approval.kind==='sandbox'?'沙箱审批 '+(x.approvalId??''):'审批 '+(x.decision??''))+' '+(x.httpStatus??(x.canceled?'取消':'无回执'))+
        (x.elapsedMs==null?'':' '+x.elapsedMs+'ms')).join(' → ');
      lines.push('| '+[caseId,turn.index,outcome,(turn.pre_ui_engine_reads??0)+' / '+(turn.engine_reply_reads??0),
        actions||'—',failure?[failure.code,failure.worker.code,failure.worker.operation].filter(Boolean).join(' · '):replies||'—',
        turn.diagnostic_trace?.traceId??'—'].map(cell).join(' | ')+' |');
    }
    lines.push('', '## 发送链路计时', '',
      '| 用例 | 回合 | 点击 → 发起建会话 ms | 建会话 HTTP | 建会话耗时 ms | 点击 → 204 ms | 60 秒检查点 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- |');
    const elapsed = (start,end)=>Number.isFinite(start) && Number.isFinite(end) && end>=start ? Math.round(end-start) : null;
    for (const {caseId,turn} of firstSendTurns) {
      const create = turn.create_session_http;
      lines.push('| ' + [caseId, turn.index, elapsed(turn.submitted_at,create?.started_at), create?.http_status,
        elapsed(create?.started_at,create?.response_at),
        !turn.run_recovery && turn.submission_http_status===204 ? elapsed(turn.submitted_at,turn.submission_http_response_at) : null,
        turn.submission_wait_checkpoint_at ? '已到检查点，继续观测原轮' : '—'].map(cell).join(' | ') + ' |');
    }
  }
  if (Object.keys(flowMetrics.byChannel).length) {
    const channels={desktop:'真实桌面','desktop-loopback-engine':'桌面关联的引擎直连',
      'isolated-engine':'独立引擎','local-loopback':'隔离回环',local:'隔离环境',unknown:'来源未识别'};
    const timeCell = stage => {
      if (stage.status === 'measured') return stage.durationMs;
      if (stage.status === 'failed') return stage.durationMs == null ? '失败' : '失败，等待 '+stage.durationMs;
      return ({missing:'缺测',pending:'待确认','not-applicable':'不适用'})[stage.status] ?? '缺测';
    };
    lines.push('', '## 实测链路耗时', '',
      '以毫秒记录，同一回合使用已关联的提交、引擎和桌面观察时点。P50 和 P95 仅使用有效样本。来源、缺测原因及原始模型用量见 `run.json` 的 `flowMetrics`。', '',
      '| 通道 | 阶段 | 有效样本 | 缺测 | 失败 | 待确认 | P50 ms | P95 ms |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const [channel, group] of Object.entries(flowMetrics.byChannel)) {
      for (const name of flowStageNames) {
        const stats=group.stages[name];
        if (stats.notApplicable===group.turns) continue;
        lines.push('| ' + [channels[channel] ?? channel,flowStageLabels[name],stats.measured,stats.missing,
          stats.failed,stats.pending,stats.p50Ms,stats.p95Ms].map(cell).join(' | ') + ' |');
      }
    }
    lines.push('', '| 用例 | 回合 | 通道 | 发送至 204 ms | 发送至首段正文 ms | 发送至引擎终态 ms | 终态至桌面确认 ms | CDP 读取超时 |',
      '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |');
    for (const item of flowMetrics.cases) {
      for (const turn of item.turns) {
        lines.push('| ['+item.caseId+'](cases/'+item.caseId+'/result.json) | ' +
          [turn.index,channels[turn.channel] ?? turn.channel,...flowStageNames.map(name=>timeCell(turn.stages[name])),
            turn.cdp.observedReadTimeouts].map(cell).join(' | ') + ' |');
      }
    }
  }
  const netHealth = result.capture?.networkHealth;
  if (netHealth && netHealth.totalRequests > 0) {
    const mwSummary = Object.entries(netHealth.mwErrorCodes ?? {}).map(([k, v]) => k + '×' + v).join('、') || '无';
    lines.push('', '## 客户端网络健康', '',
      '以下为整个客户端窗口的全量统计（含历史工作区后台流量），上方「按请求去重后」仅统计归属到本批次用例的请求。', '',
      '| 总请求数 | OPTIONS 预检 | OPTIONS 占比 | 最大并发工作区 SSE | HTTP 409 | ERR_ABORTED | ERR_INSUFFICIENT_RESOURCES | MW 错误码 |',
      '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
      '| ' + [netHealth.totalRequests, netHealth.optionsRequests, netHealth.optionsRatioPct + '%',
        netHealth.maxConcurrentWorkspaceSSE, netHealth.http409Count, netHealth.errAbortedCount,
        netHealth.errInsufficientResourcesCount, mwSummary].map(cell).join(' | ') + ' |');
    const after204=netHealth.errAbortedAfterPrompt204Count;
    if (Number.isInteger(after204)) {
      lines.push('', '全窗口 '+netHealth.errAbortedCount+' 次 ERR_ABORTED 中，有 '+after204+
        ' 次发生在同一条 prompt_async 提交收到 HTTP 204 之后。此项只统计已受理后取消，不能据此判定该轮失败或完成。');
    }
    const inv = result.workspaceInventory ?? netHealth.existingWorkspaces;
    if (inv?.qaCount > 10) {
      lines.push('', '⚠️ 当前开发客户端已累计 ' + inv.qaCount + ' 个历史 QA 测试工作区（总计 ' + inv.total +
        ' 个工作区），建议清理或重置 dev userDataDir 后再跑回归，避免后台 deliverables-summary 轮询干扰实测结果。');
    }
    const bg = netHealth.backgroundTraffic;
    if (bg?.requests > 0) {
      lines.push('', '其中历史非本批次工作区背景流量：请求 ' + bg.requests + ' 次，HTTP 409 ' +
        bg.http409Count + ' 次，ERR_ABORTED ' + bg.errAbortedCount + ' 次。');
    }
    const summaries=netHealth.deliverablesSummary;
    if(summaries?.workspaceCount){
      lines.push('', '整个客户端窗口对 '+summaries.workspaceCount+' 个工作区发起交付物摘要查询，GET '+
        summaries.get+' 次，OPTIONS '+summaries.options+' 次。脚本读取原轮消息的次数单列在「原轮结算与恢复」。');
    }
    const list=netHealth.workspaceList;
    if (list?.get) {
      lines.push('', '窗口发起 GET /workspaces '+list.get+' 次，取得 '+(list.count ?? 0)+' 条响应耗时。'+
        (list.count ? 'P95 '+(list.sampleCount<list.count?'估计值':'')+'为 '+list.p95Ms+' ms（样本 '+list.sampleCount+' 条），最大 '+list.maxMs+' ms。' : '')+
        '不含测试进程直接发出的请求。');
    }
    if (netHealth.slowestRoutes?.length) {
      lines.push('', '慢路由按 P50 降序排列。耗时计算到收到响应头为止。超过 500 条时按全程均匀蓄水池样本估算分位数，总数与最大值覆盖全部已计时响应。');
      lines.push('', '| 慢路由 Top 10 | 已计时响应 | 分位数样本 | P50 ms | P95 ms | 最大 ms |',
        '| --- | ---: | ---: | ---: | ---: | ---: |');
      for (const r of netHealth.slowestRoutes) {
        lines.push('| ' + [r.route, r.count, r.sampleCount, r.p50Ms, r.p95Ms, r.maxMs].map(cell).join(' | ') + ' |');
      }
    }
    const backlogCases = rows.filter(r => r.env_load_at_start &&
      (r.env_load_at_start.openWorkspaceSSE >= 3 || r.env_load_at_start.errInsufficientResourcesCount > 0 || r.env_load_at_start.openRequests >= 10));
    if (backlogCases.length) {
      lines.push('', '起跑时已有客户端连接积压的用例：' + backlogCases.map(r =>
        r.case_id + '（SSE=' + r.env_load_at_start.openWorkspaceSSE + '，在途请求=' + r.env_load_at_start.openRequests + '）').join('、') + '。');
    }
  }
  lines.push(...renderNetworkReport(result.networkAnalysis));
  if (result.validation) lines.push(...renderValidation(result.validation,result.comparison));
  if(result.diagnosticWarning)lines.push('',result.diagnosticWarning);
  lines.push(...renderDiagnostics(result.diagnostics),...renderPerfAndCompareMarkdown(result));
  lines.push(...renderStageResources(result.performance?.stageAlignment));
  lines.push(...renderWorkerPerf(result.workerPerf));
  if(result.workerKernel)lines.push(...kernelLines(result.workerKernel.analysis??result.workerKernel));
  if(rows.some(r=>r.special)) {
    lines.push('', '## 专项验收', '');
    for(const r of rows.filter(row=>row.special)) {
      const checks=r.grading?.checks ?? [];
      const scopeText = cleanText(r.special.scope ?? '执行范围尚未取得').replace(/。+$/, '');
      lines.push('- ['+r.case_id+'](cases/'+r.case_id+'/result.json)　'+scopeText+
        '。通过 '+checks.filter(c=>c.status==='passed').length+'/'+checks.length+' 项。');
      if(Array.isArray(r.special.modelRequests) && Array.isArray(r.special.toolExecutions))
        lines.push('  - 独立记录的模型请求 '+r.special.modelRequests.length+' 次，工具执行 '+r.special.toolExecutions.length+' 次。');
      for(const c of checks.filter(c=>c.status!=='passed')) {
        const detail=typeof c.detail==='string' && c.detail ? ' · '+cell(cleanText(c.detail)) : '';
        lines.push('  - '+(labels[c.status]??c.status)+' · '+cell(c.label)+detail);
      }
      if(r.grading?.missing?.length)lines.push('  - 证据缺口 · '+r.grading.missing.map(cell).join('、'));
      if(r.grading?.outsideScope?.length)lines.push('  - 本用例覆盖范围外 · '+r.grading.outsideScope.map(cell).join('、'));
    }
  }
  lines.push('', '逐题 result.json 包含输入提示、轮次、模型与工具、断言及缺失证据。run.json 汇总本轮状态。', '');
  await atomicWrite(path.join(dir, '报告.md'), lines.join('\n'));
  return result;
}
