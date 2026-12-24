import { findAcceptedPromptRequest, nonDispatch, validOperationId } from './submission-receipt.mjs';

export const flowStageNames = Object.freeze([
  'submitToAccepted',
  'submitToFirstVisible',
  'submitToEngineTerminal',
  'engineTerminalToDesktopReadback',
]);

const hasId = value => typeof value === 'string' && value.length > 0;
const timestamp = value => Number.isFinite(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const absent = (status, reason, source = null) => ({status, durationMs:null, source, reason});

function interval(start, end, source, outcome = {}) {
  if (!timestamp(start) || !timestamp(end) || end < start) {
    return absent(outcome.status ?? 'missing', outcome.reason ??
      (timestamp(start) && timestamp(end) ? 'reversed-timestamps' : 'missing-timestamp'), source);
  }
  return {status:outcome.status ?? 'measured', durationMs:Math.round(end-start), source,
    ...(outcome.reason ? {reason:outcome.reason} : {})};
}

function channelFor(row, turn) {
  if (turn.submit_channel === 'desktop-loopback-engine') return 'desktop-loopback-engine';
  if (turn.source === 'isolated-engine') return 'isolated-engine';
  if (row.case_id === 'FLOW-SESSION-LOOPBACK') return 'local-loopback';
  if (row.transport === 'local') return 'local';
  if (row.transport === 'desktop' || turn.desktop_submit_state || turn.desktop_reply_readback ||
      timestamp(turn.desktop_user_message_observed_at) || timestamp(turn.first_visible_observed_at) ||
      (Array.isArray(row.desktop_stages) && row.desktop_stages.length > 0) ||
      (Array.isArray(row.turns) && row.turns.some(item => item.desktop_submit_state || item.desktop_reply_readback ||
        timestamp(item.desktop_user_message_observed_at) || timestamp(item.first_visible_observed_at)))) return 'desktop';
  return 'unknown';
}

function originalRequest(row, turn) {
  if (turn.submission_correlation === 'ambiguous-http' || turn.desktop_submit_state === 'not-submitted') return null;
  const request = findAcceptedPromptRequest(row.workspace_network ?? turn.network ?? [], row.workspaceId, turn);
  return request && (!hasId(turn.submit_request_id) || turn.submit_request_id === request.request_id) ? request : null;
}

function directAcceptedReceipt(row, turn) {
  if (turn.submission_correlation === 'ambiguous-http' || turn.submission_receipt_mismatch ||
      turn.desktop_submit_state === 'not-submitted' || !hasId(row.workspaceId) ||
      !hasId(turn.sessionId) || !hasId(turn.messageID)) return null;
  const receipt = turn.submission_receipt;
  return !nonDispatch(turn) && !nonDispatch(receipt) && receipt?.status === 204 && receipt.workspaceId === row.workspaceId &&
    receipt.sessionId === turn.sessionId && receipt.messageID === turn.messageID ? receipt : null;
}

function acceptance(turn, channel, request, directReceipt, missing) {
  if(nonDispatch(turn) || nonDispatch(turn.submission_receipt))
    return absent('not-applicable','prompt-not-dispatched','run-recovery');
  if (turn.run_recovery==='reattached' || request?.run_recovery==='reattached' || directReceipt?.run_recovery==='reattached')
    return absent('not-applicable','prompt-reattached','run-recovery');
  if (channel === 'desktop') {
    const source = 'cdp-prompt-http-204';
    if (request) {
      if (!timestamp(request.response_at) || request.response_at < request.started_at) {
        return absent('missing', 'response-timestamp-unavailable', source);
      }
      return interval(turn.submitted_at, request.response_at, source);
    }
    if (turn.desktop_rejection && turn.desktop_submit_state === 'not-submitted') {
      return absent('failed', 'desktop-rejected-before-request', 'desktop-rejection');
    }
    if (turn.submission_correlation === 'ambiguous-http') return absent('missing', 'ambiguous-prompt-requests', source);
    return absent(missing, 'unique-prompt-204-unavailable', source);
  }
  if (channel === 'local-loopback' || channel === 'desktop-loopback-engine') {
    const source = channel === 'local-loopback' ? 'local-sdk-http-204' : 'loopback-engine-http-204';
    const accepted = channel === 'local-loopback' ? turn.promptAccepted === true : Boolean(directReceipt);
    const responseAt = channel === 'local-loopback'
      ? turn.submission_http_response_at
      : (directReceipt?.response_at ?? turn.submission_http_response_at);
    if (accepted && timestamp(responseAt)) return interval(turn.submitted_at, responseAt, source);
    return absent(accepted ? 'missing' : missing,
      accepted ? 'response-timestamp-unavailable' : 'unique-prompt-204-unavailable', source);
  }
  if (channel === 'isolated-engine') {
    return absent('not-applicable', 'no-http-acceptance');
  }
  return absent(missing, 'submission-source-unavailable');
}

function terminalObservation(turn, channel, lateReadback) {
  if (channel === 'isolated-engine' && turn.status === 'completed') {
    return {at:turn.ended_at, source:'isolated-engine-terminal'};
  }
  if (channel === 'local-loopback' && turn.status === 'completed' && turn.promptAccepted === true) {
    // The loopback driver assigns ended_at only after a matching terminal assistant in this turn's history.
    return {at:turn.ended_at, source:'local-sdk-terminal-poll'};
  }
  if (channel === 'desktop-loopback-engine' && turn.engine_terminal_verified_assistant_id === turn.assistant_message_id) {
    return {at:turn.engine_terminal_verified_at, source:'loopback-engine-terminal-poll'};
  }
  if (channel === 'desktop') {
    const late = lateReadback && turn.engine_terminal_observed_at === turn.desktop_reply_readback.ended_at;
    return {at:turn.engine_terminal_observed_at, source:late ? 'late-engine-terminal-poll' : 'engine-terminal-poll', late};
  }
  return {at:null, source:null};
}

function desktopReadback(turn, terminal, missing) {
  const readback = turn.desktop_reply_readback;
  const source = readback?.late_confirmed ? 'engine-poll-and-late-desktop-dom' : 'engine-poll-and-desktop-dom';
  if (!readback) return absent(missing, 'desktop-readback-unavailable', source);
  if (!hasId(readback.assistant_id) || readback.assistant_id !== turn.assistant_message_id) {
    return absent(missing, 'assistant-id-mismatch', source);
  }
  if (readback.status === 'waiting') return absent('pending', 'awaiting-desktop-readback', source);
  if (readback.status !== 'confirmed') {
    return interval(readback.started_at, readback.ended_at, 'desktop-readback-wait',
      {status:'failed',reason:readback.reason ?? readback.status});
  }
  if (terminal.late) return absent('missing', 'terminal-first-observed-with-late-readback', source);
  return interval(terminal.at, readback.ended_at, source);
}

function toolCallMetrics(turn) {
  if (!Array.isArray(turn.tools)) return {observedCount:null,byStatus:{},unboundEntries:null,ambiguousCalls:null};
  const statuses = new Map();
  const ambiguous = new Set();
  let unboundEntries = 0;
  for (const tool of turn.tools) {
    if (!hasId(tool.callId) || !hasId(tool.status) ||
        (hasId(tool.owner_sessionId) && tool.owner_sessionId!==turn.sessionId) ||
        (hasId(tool.owner_messageID) && tool.owner_messageID!==turn.messageID)) {
      unboundEntries++;
      continue;
    }
    if (statuses.has(tool.callId) && statuses.get(tool.callId)!==tool.status) ambiguous.add(tool.callId);
    statuses.set(tool.callId,tool.status);
  }
  for (const callId of ambiguous) statuses.delete(callId);
  const byStatus = new Map();
  for (const status of statuses.values()) byStatus.set(status,(byStatus.get(status) ?? 0)+1);
  return {observedCount:statuses.size,byStatus:Object.fromEntries(byStatus),unboundEntries,ambiguousCalls:ambiguous.size};
}

function modelUsageMetrics(turn) {
  return (turn.steps ?? []).filter(step=>hasId(step.id)).map(step=>({
    assistantId:step.id, modelCallId:step.modelCallId ?? null, provider:step.provider ?? null, model:step.model ?? null,
    input:count(step.tokens?.input), cacheRead:count(step.tokens?.cache?.read), cacheWrite:count(step.tokens?.cache?.write),
  }));
}

function turnMetrics(row, turn, index) {
  const channel = channelFor(row, turn);
  const request = channel === 'desktop' ? originalRequest(row, turn) : null;
  const directReceipt = channel === 'desktop-loopback-engine' ? directAcceptedReceipt(row, turn) : null;
  const persistedDirectReceipt = directReceipt?.engineMessageObserved === true && timestamp(turn.submitted_at) &&
    timestamp(turn.engine_user_message_verified_at) && turn.engine_user_message_verified_at >= turn.submitted_at;
  const operationReceipt = request ?? (persistedDirectReceipt ? directReceipt : null);
  const operationId = operationReceipt?.operation_id_source === 'response_header' && validOperationId(operationReceipt.operationId)
    ? operationReceipt.operationId : null;
  const ids = {sessionId:turn.sessionId ?? null, messageId:turn.messageID ?? null,
    ...(turn.submitted_message_id ? {submittedMessageId:turn.submitted_message_id} : {}),
    assistantId:turn.assistant_message_id ?? turn.assistantId ?? null, requestId:request?.request_id ?? null, operationId};
  const bound = hasId(ids.sessionId) && hasId(ids.messageId) && hasId(ids.assistantId);
  const missing = turn.status === 'running' ? 'pending' : 'missing';
  const terminal = terminalObservation(turn, channel, turn.desktop_reply_readback?.late_confirmed === true);
  const desktopUnavailable = channel === 'unknown' ? absent(missing,'submission-source-unavailable') :
    absent('not-applicable','no-desktop-submission');
  const timeouts = count(turn.cdp_read_timeouts);
  const userConfirmationDeferredAfterMs = channel === 'desktop'
    ? interval(turn.submitted_at,turn.desktop_confirmation_deferred_at,'desktop-user-confirmation').durationMs : null;
  const turnStart = timestamp(turn.submitted_at) ? turn.submitted_at : (channel === 'isolated-engine' ? turn.started_at : null);
  const timeoutAborted = turn.status === 'timeout' &&
    (Boolean(turn.stop_requested) || turn.desktop_settlement_readback?.engine_error === true || /MessageAbortedError/i.test(turn.reason ?? ''));
  const stalledAborted = turn.status === 'failed' && Boolean(turn.stalled_approval);
  const recovery=turn.run_recovery ?? request?.run_recovery ?? turn.submission_receipt?.run_recovery;
  const notDispatched=Boolean(recovery) || (turn.desktop_submit_state==='not-submitted' &&
    turn.desktop_rejection?.code==='DESKTOP_RESEND_NOT_DISPATCHED');
  const noRequest=absent('not-applicable',recovery==='reattached'?'prompt-reattached':
    recovery?'prompt-not-dispatched':'resend-not-dispatched');
  const failedRequest = request && !bound && turn.desktop_submit_state==='settled' && turn.product_failure?.worker;
  return {
    index:turn.index ?? index+1, status:turn.status, channel, ids,
    stages:{
      submitToAccepted:acceptance(turn,channel,request,directReceipt,missing),
      submitToFirstVisible:notDispatched ? noRequest : channel !== 'desktop' ? desktopUnavailable : bound && timestamp(turn.first_visible_observed_at)
        ? interval(turn.submitted_at,turn.first_visible_observed_at,'desktop-dom-first-visible')
        : absent(missing,'bound-visible-reply-unavailable','desktop-dom-first-visible'),
      submitToEngineTerminal:notDispatched ? noRequest : failedRequest
        ? interval(turnStart,failedRequest.endedAt,'session.worker-runner',{status:'failed',reason:'engine-prompt-failed'})
        : stalledAborted
        ? interval(turnStart,turn.stalled_approval.detected_at ?? turn.ended_at,'stalled-approval-abort',{status:'failed',reason:turn.stalled_approval.kind==='sandbox'?'sandbox-approval-stalled':'permission-auto-resolve-stalled'})
        : turn.question_timeout
        ? interval(turnStart,turn.question_timeout.at,'question-wait-timeout',{status:'failed',reason:'question-input-timeout'})
        : timeoutAborted
        ? interval(turnStart,turn.ended_at,'turn-timeout-abort',{status:'failed',reason:'turn-timeout-aborted'})
        : bound && timestamp(terminal.at)
          ? interval(turnStart,terminal.at,terminal.source,turn.engine_error ? {status:'failed',reason:'engine-terminal-error'} : {})
          : absent(missing,'bound-engine-terminal-unavailable',terminal.source),
      engineTerminalToDesktopReadback:notDispatched ? noRequest : failedRequest ? absent('not-applicable','request-failed-before-assistant') :
        stalledAborted ? absent('not-applicable','aborted-on-stalled-approval') :
        turn.question_timeout ? absent('not-applicable','question-input-timeout') :
        channel !== 'desktop' ? desktopUnavailable : bound
        ? desktopReadback(turn,terminal,missing) : absent(missing,'bound-assistant-unavailable','engine-poll-and-desktop-dom'),
    },
    cdp:{observedReadTimeouts:timeouts ?? (channel==='desktop' && turn.desktop_reply_readback ? 0 : null),
      readbackStatus:turn.desktop_reply_readback?.status ?? null,
      ...(userConfirmationDeferredAfterMs !== null ? {userConfirmationDeferredAfterMs} : {})},
    toolCalls:toolCallMetrics(turn), modelUsage:modelUsageMetrics(turn),
  };
}

function caseMetrics(row) {
  const recovery = row.desktop_recovery;
  return {
    caseId:row.case_id, status:row.status, durationMs:interval(row.started_at,row.ended_at,'case-clock').durationMs,
    desktopStages:(row.desktop_stages ?? []).map(stage=>({name:stage.name,status:stage.status,
      durationMs:Number.isFinite(stage.elapsed_ms) && stage.elapsed_ms>=0 ? stage.elapsed_ms : null})),
    turns:(row.turns ?? []).map((turn,index)=>turnMetrics(row,turn,index)),
    cdp:{connectionRecovery:recovery ? {status:recovery.status,stage:recovery.stage ?? null,code:recovery.initial_code ?? null} : null},
  };
}

function stageSummary(stages) {
  const statuses = {measured:0, missing:0, failed:0, pending:0, notApplicable:0};
  const durations = [];
  const samplesBySource = {};
  for (const stage of stages) {
    statuses[stage.status==='not-applicable' ? 'notApplicable' : stage.status]++;
    if (stage.status === 'measured') {
      durations.push(stage.durationMs);
      samplesBySource[stage.source] = (samplesBySource[stage.source] ?? 0)+1;
    }
  }
  durations.sort((left,right)=>left-right);
  const percentile = fraction => durations[Math.ceil(durations.length*fraction)-1] ?? null;
  return {...statuses, samplesBySource, p50Ms:percentile(0.50), p95Ms:percentile(0.95)};
}

export function summarizeFlowMetrics(rows) {
  const cases = rows.map(caseMetrics);
  const groups = new Map();
  for (const item of cases) {
    for (const turn of item.turns) {
      if (!groups.has(turn.channel)) groups.set(turn.channel, []);
      groups.get(turn.channel).push(turn);
    }
  }
  const byChannel = Object.fromEntries([...groups].map(([channel,turns])=>{
    const timeoutCounts = turns.map(turn=>turn.cdp.observedReadTimeouts).filter(value=>value!==null);
    const stages = Object.fromEntries(flowStageNames.map(name=>[name,stageSummary(turns.map(turn=>turn.stages[name]))]));
    return [channel,{turns:turns.length,stages,cdp:{turnsWithTimeoutCount:timeoutCounts.length,
      turnsWithReadTimeouts:timeoutCounts.filter(value=>value>0).length,
      observedReadTimeouts:timeoutCounts.length ? timeoutCounts.reduce((sum,value)=>sum+value,0) : null}}];
  }));
  return {unit:'ms',percentileMethod:'nearest-rank',cases,byChannel};
}
