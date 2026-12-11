import path from 'node:path';
import { atomicWrite, cleanText, saveJson } from './storage.mjs';
import { compareValidation, summarizeValidation } from './validation.mjs';
import { flowStageLabels, renderValidation } from './validation-report.mjs';
import { passesStrictCase } from './grade.mjs';
import { flowStageNames, summarizeFlowMetrics } from './flow-metrics.mjs';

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
export function present(row) {
  const turns = row.turns || [];
  const tools = Array.isArray(row.special?.toolExecutions) ? row.special.toolExecutions.length :
    turns.reduce((sum, t) => sum + (t.tools?.length || 0), 0);
  const strictPassed=passesStrictCase(row);
  const business=row.grading?.business ?? 'unverified';
  const evidence=row.grading?.evidence ?? 'missing';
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
    verificationReason=firstMissing ?? reviewReason ?? firstUnverified ??
      (business==='passed' && evidence!=='complete' ? '证据不足' : null);
  }
  const flowDiagnostic=row.error?.message ?? row.blockedReason ?? row.reason ?? null;
  const readbacks=turns.filter(turn=>turn.desktop_reply_readback)
    .map(turn=>({turn:turn.index,...turn.desktop_reply_readback,cdpReadTimeouts:turn.cdp_read_timeouts??0}));
  const resends=turns.filter(turn=>turn.desktop_resend).map(turn=>({
    turn:turn.index,originalMessageId:turn.desktop_resend.original_message_id,
    messageId:turn.messageID,operationId:turn.operationId,promptVerified:Boolean(turn.desktop_resend.prompt_verified_at),
  }));
  const completedReason=row.status==='completed' && !strictPassed
    ? checkFailure ?? firstMissing ?? (pendingReview?'待人工复核':null) : null;
  return {
    case_id: row.case_id, run_id: row.run_id, status: row.status, flowStatus: row.status,
    business, evidence, verificationStatus, verificationReason, turns: turns.length, tools,
    elapsedMs: row.started_at && row.ended_at ? row.ended_at - row.started_at : null,
    strictPassed, started:row.started_at!=null,
    reason: flowDiagnostic ?? completedReason,
    flowReason: row.status==='completed' ? null : flowDiagnostic,
    ...(row.flow_recovery ? {flowRecovery:row.flow_recovery} : {}),
    ...(row.error?.code ? {errorCode:row.error.code} : {}),
    ...(row.error?.connectionPhase ? {connectionPhase:row.error.connectionPhase} : {}),
    ...(row.grading?.engineBusiness ? {engineBusiness:row.grading.engineBusiness} : {}),
    ...(row.grading?.manualReview?.length ? {manualReview:row.grading.manualReview} : {}),
    ...(row.renderer_workspace ? {rendererWorkspace:row.renderer_workspace} : {}),
    scope: row.special?.scope ?? null, transport: row.transport ?? null,
    ...(row.grading?.outsideScope?.length ? { outsideScope: row.grading.outsideScope } : {}),
    ...(row.desktop_failure ? { desktopFailure: row.desktop_failure } : {}),
    ...(row.desktop_recovery ? { desktopRecovery: row.desktop_recovery } : {}),
    ...(row.desktop_post_submit_recovery ? { desktopPostSubmitRecovery: row.desktop_post_submit_recovery } : {}),
    ...(row.desktop_transition_guard ? { desktopTransitionGuard: row.desktop_transition_guard } : {}),
    ...(row.desktop_stages?.length ? { desktopStages: row.desktop_stages } : {}),
    ...(readbacks.length ? {desktopReplyReadbacks:readbacks} : {}),
    ...(resends.length ? {desktopResends:resends} : {}),
    modelRequests: Array.isArray(row.special?.modelRequests) ? row.special.modelRequests.length : null,
    result: 'cases/' + row.case_id + '/result.json'
  };
}

export async function writeReport(dir, state, rows, {plan, baseline}={}) {
  const cases = rows.map(present);
  const flowCompleted=cases.filter(c=>c.flowStatus==='completed').length;
  const flowMetrics = summarizeFlowMetrics(rows);
  const result = {...state, cases, flowMetrics, counts: {
    total: cases.length, completed:flowCompleted, flowCompleted,
    verificationPassed: cases.filter(c=>c.verificationStatus==='passed').length,
    verificationFailed: cases.filter(c=>c.verificationStatus==='failed').length,
    verificationUnverified: cases.filter(c=>c.verificationStatus==='unverified').length,
    passed: cases.filter(c => c.status === 'completed' && c.business === 'passed').length,
    strictPassed: cases.filter(c=>c.strictPassed).length,
    enginePassed: cases.filter(c=>c.engineBusiness==='passed').length,
    engineFailed: cases.filter(c=>c.engineBusiness==='failed').length,
    desktopReadbackIssues:cases.filter(c=>c.desktopReplyReadbacks?.some(item=>['timeout','unavailable'].includes(item.status))).length,
    manualReviewPending: cases.filter(c => c.manualReview?.some(item=>item.status==='pending')).length,
    evidenceComplete: cases.filter(c => c.evidence === 'complete').length,
    businessFailed: cases.filter(c => c.business === 'failed').length,
    blocked: cases.filter(c => c.status === 'blocked').length,
    preconditionUnmet: cases.filter(c => c.status === 'precondition-unmet').length,
    cancelledBeforeStart:cases.filter(c=>c.status==='cancelled' && !c.started).length,
  }};
  if (plan) {
    result.validation = summarizeValidation(plan, rows);
    if (baseline && state.ended_at) result.comparison = compareValidation(result, baseline);
  }
  await saveJson(path.join(dir, 'run.json'), result);
  const lines = ['# Dev 客户端自动化测试', '', '执行编号 ' + state.runId,
    '', '模式 ' + state.mode + '，当前状态 ' + (labels[state.status] ?? state.status)];
  if (state.mode==='run' && state.exitGate) {
    lines.push('', state.exitGate==='strict' ? '退出码同时检查流程完成和严格验收。' : '退出码按流程完成状态判断。');
  }
  if (state.target?.rendererBundle === 'compiled') lines.push('', '使用编译后的客户端前端。');
  if (state.target?.rendererBundle === 'vite-dev') lines.push('', '使用 Vite 开发前端。');
  if (state.error) lines.push('', '运行诊断：' + cleanText(state.error.message));
  if (state.product?.runtimeBindingError) {
    lines.push('', '运行目录诊断：'+cleanText(state.product.runtimeBindingError));
  }
  if (state.desktopTransitionGuard) {
    const {blockingCaseId, reason} = state.desktopTransitionGuard;
    lines.push('', '桌面批次停在 ' + cell(blockingCaseId) + '。上一题提交状态待确认（' + cell(reason) + '）。');
  }
  if (state.flowErrorStop) {
    const {limit,errors,cancelledBeforeStart}=state.flowErrorStop;
    lines.push('', '流程错误上限 '+limit+'。触发用例 '+errors.map(item=>cell(item.caseId)).join('、')+
      '，后续 '+cancelledBeforeStart+' 条停止启动。');
  }
  if (state.captureError) lines.push('', '采集诊断：' + cleanText(state.captureError.message));
  if (state.capture) {
    const stats=state.capture;
    const events=Object.values(stats.events ?? {}).reduce((a,b)=>a+b,0);
    lines.push('', '已记录 '+events+' 条采集事件，检测到 '+stats.observedErrors+' 次错误。见 [采集统计](capture-stats.json)。');
    if(events) lines.push('', '按 caseId、sessionId 或 requestId 查阅 [事件时间线](events.ndjson)。');
    if(stats.events?.backend) lines.push('', '本题关联的 [后台记录](backend.ndjson)。');
  }
  lines.push('', '共 ' + cases.length + ' 条用例，流程完成 ' + result.counts.flowCompleted +
    ' 条。结果验收通过 ' + result.counts.verificationPassed + ' 条，失败 ' + result.counts.verificationFailed +
    ' 条，待核验 ' + result.counts.verificationUnverified + ' 条。严格通过 ' + result.counts.strictPassed +
    ' 条，证据齐全 ' + result.counts.evidenceComplete + ' 条（按各用例实际范围）。受阻 ' +
    result.counts.blocked + ' 条，条件未触发 ' + result.counts.preconditionUnmet + ' 条，未启动即中断 ' +
    result.counts.cancelledBeforeStart + ' 条。',
    '', '| 用例 | 流程状态 | 流程原因 | 结果验收 | 验收原因 | 业务 | 引擎独立核验 | 证据 | 轮数 | 工具调用 | 耗时 ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |');
  for (const c of cases) {
    const trace=state.capture?.traceIndexes?.includes(c.case_id) ? ' · [标识](cases/'+c.case_id+'/trace-index.json)' : '';
    lines.push('| [' + c.case_id + '](' + c.result + ')'+trace+' | ' + [labels[c.flowStatus] ?? c.flowStatus,
      c.flowReason ? cleanText(c.flowReason) : null, labels[c.verificationStatus] ?? c.verificationStatus,
      c.verificationReason ? cleanText(c.verificationReason) : null, labels[c.business] ?? c.business,
      labels[c.engineBusiness] ?? c.engineBusiness,labels[c.evidence] ?? c.evidence,c.turns,c.tools,c.elapsedMs].map(cell).join(' | ') + ' |');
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
  const resendCases=cases.filter(c=>c.desktopResends);
  if(resendCases.length){
    lines.push('', '## 续问重发', '',
      '| 用例 | 轮次 | 原消息 ID | 重发消息 ID | 重发回执 | 原题正文核对 |',
      '| --- | ---: | --- | --- | --- | --- |');
    for(const item of resendCases){
      for(const retry of item.desktopResends){
        lines.push('| '+[item.case_id,retry.turn,retry.originalMessageId,retry.messageId,
          retry.operationId?'已采到':'待核验',retry.promptVerified?'已核对':'待核验'].map(cell).join(' | ')+' |');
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
  const desktopTurns = rows
    .filter(row => row.transport !== 'local' && row.case_id !== 'FLOW-SESSION-LOOPBACK')
    .flatMap(row => (row.turns ?? [])
      .filter(turn => turn.submission_correlation || turn.submitted_at)
      .map(turn => ({ caseId: row.case_id, turn })));
  if (desktopTurns.length) {
    lines.push('', '## 桌面回合观测', '',
      '| 用例 | 回合 | HTTP 受理 | 响应操作 ID | 引擎用户消息 | 引擎终态 | 桌面会话路由 | 桌面用户消息 | 桌面正文 | CDP 读取超时 | 请求模型 | 客户端拦截 |',
      '| --- | ---: | --- | --- | --- | --- | --- | --- | --- | ---: | --- | --- |');
    const observed = at => at ? '已观察' : '待核验';
    for (const { caseId, turn } of desktopTurns) {
      const receipt = turn.submission_http_status === 204 && turn.submission_late_receipt_at ? '204（迟到回填）' : turn.submission_http_status;
      const direct=turn.submit_channel==='desktop-loopback-engine';
      const desktopOnly=at=>direct ? '—（直连引擎）' : observed(at);
      lines.push('| ' + [caseId, turn.index, receipt ?? '待核验',
        turn.operationId && turn.operation_id_source === 'response_header' ? '已采到' : '待核验',
        observed(turn.engine_user_message_verified_at??turn.engine_user_message_observed_at),
        turn.desktop_settlement_readback ? '已补读确认' : observed(turn.engine_terminal_verified_at??turn.engine_terminal_observed_at),
        desktopOnly(turn.desktop_session_route_observed_at),
        desktopOnly(turn.desktop_user_message_observed_at), desktopOnly(turn.first_visible_observed_at),
        direct ? null : turn.cdp_read_timeouts ?? 0,
        turn.requested_model ? turn.requested_model.providerID + '/' + turn.requested_model.modelID : '待核验',
        turn.desktop_rejection?.code ?? ''].map(cell).join(' | ') + ' |');
    }
  }
  const firstSendTurns = desktopTurns.filter(({turn})=>turn.desktop_submit_state);
  if (firstSendTurns.length) {
    lines.push('', '## 发送链路计时', '',
      '| 用例 | 回合 | 点击 → 发起建会话 ms | 建会话 HTTP | 建会话耗时 ms | 点击 → 204 ms | 60 秒检查点 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- |');
    const elapsed = (start,end)=>Number.isFinite(start) && Number.isFinite(end) && end>=start ? Math.round(end-start) : null;
    for (const {caseId,turn} of firstSendTurns) {
      const create = turn.create_session_http;
      lines.push('| ' + [caseId, turn.index, elapsed(turn.submitted_at,create?.started_at), create?.http_status,
        elapsed(create?.started_at,create?.response_at),
        turn.submission_http_status===204 ? elapsed(turn.submitted_at,turn.submission_http_response_at) : null,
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
      '| 总请求数 | OPTIONS 预检 | OPTIONS 占比 | 最大并发工作区 SSE | HTTP 409 | ERR_ABORTED | ERR_INSUFFICIENT_RESOURCES | MW 错误码 |',
      '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
      '| ' + [netHealth.totalRequests, netHealth.optionsRequests, netHealth.optionsRatioPct + '%',
        netHealth.maxConcurrentWorkspaceSSE, netHealth.http409Count, netHealth.errAbortedCount,
        netHealth.errInsufficientResourcesCount, mwSummary].map(cell).join(' | ') + ' |');
    if (netHealth.slowestRoutes?.length) {
      lines.push('', '| 慢路由 Top 10 | 次数 | P50 ms | P95 ms | 最大 ms |',
        '| --- | ---: | ---: | ---: | ---: |');
      for (const r of netHealth.slowestRoutes) {
        lines.push('| ' + [r.route, r.count, r.p50Ms, r.p95Ms, r.maxMs].map(cell).join(' | ') + ' |');
      }
    }
    const backlogCases = rows.filter(r => r.env_load_at_start &&
      (r.env_load_at_start.openWorkspaceSSE >= 3 || r.env_load_at_start.errInsufficientResourcesCount > 0 || r.env_load_at_start.openRequests >= 10));
    if (backlogCases.length) {
      lines.push('', '起跑时已有客户端连接积压的用例：' + backlogCases.map(r =>
        r.case_id + '（SSE=' + r.env_load_at_start.openWorkspaceSSE + '，在途请求=' + r.env_load_at_start.openRequests + '）').join('、') + '。');
    }
  }
  if (result.validation) lines.push(...renderValidation(result.validation,result.comparison));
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
