import {retainTranscriptStamp} from './desktop-readback.mjs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {cleanText,errorDetail,saveJson} from './storage.mjs';
import {findAcceptedPromptRequest,scopedPromptResponses,nonDispatch,recoveryFromHeaders,validOperationId} from './submission-receipt.mjs';

export const operationIdHeader = 'x-mw-operation-id';
export const submissionObservationMs = 60000;

export function recordDesktopPromptRequest(turn,request) {
  turn.sessionId=request.sessionId;
  // Late 204 sampling must not move observation back to the failed engine turn.
  if (!turn.submitted_message_id) turn.messageID=request.messageID;
  turn.submit_request_id=request.request_id??null;
  if(request.run_recovery)turn.run_recovery=request.run_recovery;
  else delete turn.run_recovery;
  turn.operationId=nonDispatch(request)?null:request.operationId??null;
  turn.operation_id_source=turn.operationId?(request.operation_id_source??'request_header'):null;
  if(request.operation_header)turn.operation_header={...request.operation_header};
  else delete turn.operation_header;
  if(request.requestedModel)turn.requested_model=request.requestedModel;
  turn.submission_http_status=request.http_status;
  turn.submission_http_started_at=request.started_at;
  turn.submission_http_response_at=request.response_at??null;
  if(nonDispatch(request))delete turn.submission_late_receipt_at;
  if(!nonDispatch(request) && request.http_status===204 && Number.isFinite(request.response_at) &&
      (request.response_at>turn.submitted_at+submissionObservationMs ||
       (Number.isFinite(turn.ended_at) && request.response_at>turn.ended_at))){
    turn.submission_late_receipt_at=request.response_at;
  }
}

export function reconcileCapturedPromptReceipts(row) {
  let matched=0;
  for (const turn of row.turns) {
    if (turn.submission_correlation==='ambiguous-http' || turn.desktop_submit_state==='not-submitted') continue;
    const network=row.workspace_network??[];
    // ExtraInfo can arrive after the DOM and even after loadingFailed.
    const receipt=scopedPromptResponses(network,row.workspaceId,turn)
      .find(req=>nonDispatch(req) && req.request_id===turn.submit_request_id)
      ?? findAcceptedPromptRequest(network,row.workspaceId,turn);
    if (!receipt || (Number.isFinite(turn.ended_at) && receipt.started_at>turn.ended_at) ||
        (turn.submit_request_id && turn.submit_request_id!==receipt.request_id) ||
        (turn.submission_http_status===204 && turn.run_recovery===receipt.run_recovery && turn.operationId===(receipt.operationId??null) &&
         turn.operation_id_source===(receipt.operation_id_source??null) &&
         JSON.stringify(turn.operation_header)===JSON.stringify(receipt.operation_header))) continue;
    recordDesktopPromptRequest(turn,receipt);
    matched++;
  }
  return matched;
}

export function readSubmissionOperationId(status, value) {
  const operationId = status === 204 && validOperationId(value) ? value : null;
  return { operationId, operation_id_source: operationId ? 'response_header' : null };
}

export function isEngineObservationTimeout(error) {
  return error?.code === 'WORKSPACE_REQUEST_TIMEOUT' || error?.httpStatus === 408;
}

export function pendingDesktopNavigation(row) {
  if (row?.desktop_navigation_pending) return row.desktop_navigation_pending;
  const evidence = row?.scenario_evidence?.workspace;
  if (!evidence?.switches?.some(action => action.target_id === row.peerWorkspaceId &&
      action.navigation_attempted_at && !action.navigation_rejected_at) ||
      evidence.switches.some(action => action.target_id === row.workspaceId && action.entered_at) ||
      row.desktop_navigation_reconciliation?.status === 'confirmed') return null;
  return {workspaceId:row.workspaceId,sessionId:evidence.sessionId,messageID:evidence.parent_message_id};
}

function needsRetrySettlement(turn) {
  const retry=turn.retry_recovery;
  return turn.later_session_turn_pending || (retry && !retry.transition_confirmed_at &&
    ['waiting','unrecovered','failed'].includes(retry.status));
}

export function desktopTransitionGuard(turns, row) {
  const turn = turns.find(candidate => {
    if (!Number.isFinite(candidate.submitted_at)) return false;
    if (candidate.submission_correlation === 'ambiguous-http') return true;
    if (candidate.desktop_submit_state === 'not-submitted') return false;
    if (candidate.question_timeout && candidate.desktop_submit_state!=='settled') return true;
    if (needsRetrySettlement(candidate)) return true;
    if (candidate.status === 'completed' || candidate.desktop_submit_state === 'settled') return false;
    if (candidate.submit_channel === 'desktop-loopback-engine') {
      return !(candidate.engine_user_message_verified_at && candidate.engine_terminal_verified_at);
    }
    return !candidate.engine_terminal_observed_at || (candidate.desktop_submit_state === 'attempted' &&
      (!candidate.desktop_user_message_observed_at || ['timeout','unavailable'].includes(candidate.desktop_reply_readback?.status)));
  });
  if (!turn) return pendingDesktopNavigation(row) ? {status:'unresolved',reason:'DESKTOP_NAVIGATION_UNCONFIRMED'} : null;
  const reason = turn.submission_correlation === 'ambiguous-http' ? 'SUBMISSION_AMBIGUOUS' :
    turn.question_timeout ? 'QUESTION_SETTLEMENT_UNCONFIRMED' :
    needsRetrySettlement(turn) ? 'RETRY_SETTLEMENT_UNCONFIRMED' :
    turn.engine_terminal_observed_at ? (turn.desktop_user_message_observed_at ? 'DESKTOP_REPLY_READBACK_UNCONFIRMED' : 'DESKTOP_ROUTE_UNCONFIRMED') :
      turn.submission_http_status === 204 ? 'ENGINE_TERMINAL_UNCONFIRMED' : 'SUBMISSION_RECEIPT_UNCONFIRMED';
  return {status:'unresolved', reason, turnIndex:turn.index};
}

export function exactDesktopUser(messages, turn) {
  if (!Array.isArray(messages)) return null;
  const users = messages.filter(message => message?.info?.sessionID === turn.sessionId &&
    message.info.role === 'user' && message.info.id === turn.messageID);
  if (users.length !== 1) return null;
  if (turn.submit_channel === 'desktop-loopback-engine') {
    const text = users[0].parts?.filter(part => part.type === 'text' && !part.synthetic && !part.ignored) ?? [];
    const partIds = turn.submitted_part_ids;
    if (!Array.isArray(partIds) || !partIds.length || text.length !== partIds.length ||
        !partIds.every((id, index) => text[index].id === id) ||
        text.map(part => part.text).join('') !== turn.prompt) return null;
  }
  return users[0];
}

export function exactDesktopTerminal(messages, turn) {
  if (!exactDesktopUser(messages,turn)) return null;
  const reply = messages.filter(message => message?.info?.sessionID === turn.sessionId && message.info.role === 'assistant' &&
    message.info.parentID === turn.messageID && !message.info.summary).at(-1);
  const info = reply?.info;
  return info?.id && Number.isFinite(info.time?.completed) &&
    (info.error || (info.finish && !['tool-calls','unknown'].includes(info.finish))) ? reply : null;
}

export function hasActiveLaterSessionTurn(messages, turn) {
  if (!Array.isArray(messages) || !turn?.sessionId || !turn?.messageID) return false;
  const sessionUsers = messages.filter(m => m?.info?.sessionID === turn.sessionId && m.info.role === 'user');
  const originalIndex = sessionUsers.findIndex(m => m.info.id === turn.messageID);
  if (originalIndex < 0) return false;
  const laterUsers = sessionUsers.slice(originalIndex + 1);
  return laterUsers.some(user => {
    const replies = messages.filter(m => m?.info?.sessionID === turn.sessionId && m.info.role === 'assistant' &&
      m.info.parentID === user.info.id && !m.info.summary);
    const last = replies.at(-1)?.info;
    return !(last?.id && Number.isFinite(last.time?.completed) &&
      (last.error || (last.finish && !['tool-calls','unknown'].includes(last.finish))));
  });
}

export function turnProgressFingerprint(messages, turn) {
  if (!Array.isArray(messages) || !turn?.sessionId || !turn?.messageID) return null;
  const assistants = messages.filter(m => m?.info?.sessionID === turn.sessionId && m.info.role === 'assistant' &&
    m.info.parentID === turn.messageID && !m.info.summary);
  let completedTools = 0, replyChars = 0, lastToolStartedAt = 0;
  for (const m of assistants) {
    for (const part of m.parts ?? []) {
      if (part?.type === 'tool') {
        if (part.state?.status === 'completed' || part.state?.status === 'error') completedTools++;
        const start=part.state?.time?.start;
        if (Number.isFinite(start)) lastToolStartedAt=Math.max(lastToolStartedAt,start);
      }
      if (part?.type === 'text' && !part.synthetic && !part.ignored && typeof part.text === 'string') replyChars += part.text.length;
    }
  }
  return { assistantCount: assistants.length, completedTools, replyChars, ...(lastToolStartedAt ? {lastToolStartedAt} : {}) };
}

function approvalAllowsLateReadback(job, row, turn) {
  if (!job.scenario_id) return true;
  if (!['permission','permission-deny'].includes(job.scenario_id) ||
      !Number.isFinite(turn.engine_terminal_observed_at)) return false;
  const evidence = row.scenario_evidence;
  const pending = evidence?.pending_approval;
  if (!pending) return true;
  const approval = evidence.approval;
  const requestId = pending.request_id;
  if (!/^(?:per|prm)_[\w-]+$/.test(requestId ?? '') || approval?.request_id !== requestId ||
      approval.ui_request_id !== requestId || approval.parent_session_id !== turn.sessionId ||
      approval.parent_message_id !== turn.messageID || !Number.isFinite(approval.clicked_at)) return false;
  const reply = job.scenario_id === 'permission' ? 'once' : 'reject';
  const route = '/workspace/'+encodeURIComponent(row.workspaceId)+'/mobilecoder/permission/'+encodeURIComponent(requestId)+'/reply';
  const matched = (row.workspace_network ?? []).filter(request => request.method === 'POST' &&
    request.workspaceId === row.workspaceId && request.path === route && request.permission_reply === reply &&
    request.started_at >= approval.clicked_at && request.http_status >= 200 && request.http_status < 300);
  return matched.length === 1;
}

export const desktopFileRecoveryDrivers = new Set(['FILE-DESKTOP-E2E','FLOW-SESSION-E2E']);

export function pendingAcceptedDesktopSettlement(row) {
  const guard=desktopTransitionGuard(row.turns,row);
  if (!guard || guard.reason==='SUBMISSION_AMBIGUOUS' || row.status==='cancelled') return false;
  const turn=row.turns.find(item=>item.index===guard.turnIndex);
  if (!turn || turn.question_timeout || turn.stop_requested===true || turn.abortReceipt) return false;
  if (turn.submit_channel==='desktop-loopback-engine') {
    const receipt=turn.submission_receipt;
    return !nonDispatch(turn) && !nonDispatch(receipt) && receipt?.status===204 && receipt.workspaceId===row.workspaceId &&
      receipt.sessionId===turn.sessionId && receipt.messageID===turn.messageID;
  }
  return Boolean(findAcceptedPromptRequest(row.workspace_network??[],row.workspaceId,turn));
}

function desktopReadbackInterrupted(row, turn) {
  return (row.status==='timeout' && turn.status==='timeout') ||
    (['failed','blocked'].includes(row.status) && ['failed','blocked'].includes(turn.status) &&
      ['CDP_CONNECTION_LOST','WORKSPACE_CONNECTION_LOST','DESKTOP_REPLY_ROUTE_CHANGED'].includes(row.error?.code));
}

export function pendingDesktopReplyRecovery(job, row) {
  const turns = row.turns;
  if (row.flow_recovery?.status === 'completed' ||
      (job.special_driver && !desktopFileRecoveryDrivers.has(job.special_driver)) ||
      !Array.isArray(job.prompts) || !job.prompts.length ||
      !Array.isArray(turns) || turns.length !== job.prompts.length || pendingDesktopNavigation(row)) return null;
  const turn = turns.at(-1);
  if (turn.question_timeout || !desktopReadbackInterrupted(row,turn) || !Number.isFinite(turn.ended_at) ||
      turn.desktop_submit_state === 'not-submitted' || turn.desktop_submit_state === 'settled' ||
      turn.submit_channel === 'desktop-loopback-engine' || turn.submission_correlation === 'ambiguous-http' ||
      turn.stop_requested === true || turn.abortReceipt || !/^ses_[\w-]+$/.test(turn.sessionId ?? '') ||
      !/^msg_[\w-]+$/.test(turn.messageID ?? '') ||
      turns.some((item, index) => item.index !== index + 1 || item.sessionId !== turn.sessionId ||
        item.submission_correlation === 'ambiguous-http' || (item !== turn && item.status !== 'completed')) ||
      !approvalAllowsLateReadback(job,row,turn)) return null;
  const receipt = findAcceptedPromptRequest(row.workspace_network ?? [], row.workspaceId, turn);
  if (!receipt || receipt.started_at > turn.ended_at || !Number.isFinite(receipt.response_at) ||
      receipt.response_at < receipt.started_at ||
      (turn.submit_request_id && turn.submit_request_id !== receipt.request_id)) return null;
  return {turn, receipt};
}

// Executed in the renderer. Use the visible transcript for the owned session and
// keep the ordinary readback selectors so hidden copies do not count as replies.
export function readLateDesktopReply(route, workspaceId, userId, assistantId, checkApproval = false, readStamp, key) {
  if (location.hash.split('?')[0] !== route || (localStorage.getItem('mobilework.react.activeWorkspace') ?? localStorage.getItem('openwork.react.activeWorkspace')) !== workspaceId) return null;
  const visible = el => el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"]');
  if ([...document.querySelectorAll('button[aria-label="停止"]')].some(visible)) return null;
  if ([...document.querySelectorAll('div[class*="--mw-question-panel-border"]')].some(visible)) return null;
  if (checkApproval && [...document.querySelectorAll('[data-permission-request-id], [data-testid="sandbox-approval-panel"]')]
    .some(el => visible(el) && !el.closest('[data-session-messages]'))) return null;
  const transcript = '[data-session-messages="true"]:not([aria-hidden="true"])';
  const users = [...document.querySelectorAll(transcript+' [data-message-role="user"][data-message-id]')].filter(visible);
  if (users.at(-1)?.dataset.messageId !== userId) return null;
  const assistant = transcript+' [data-message-role="assistant"][data-message-id="'+CSS.escape(assistantId)+'"] .markdown-content.prose';
  const text = [...document.querySelectorAll(assistant)].filter(visible).map(node => node.innerText).join('\n');
  if(!text.trim())return null;
  const stamp=readStamp?.(key,route,userId,assistantId);
  return {userId, assistantId, text, stopped:true,...(stamp?{stamp}:{})};
}

export async function recordResultVerification(row, label, verify, signal) {
  try {
    return await verify();
  } catch (error) {
    signal?.throwIfAborted();
    (row.verification_issues ??= []).push({label,error:errorDetail(error)});
  }
}

function successfulDesktopTerminal(messages, turn) {
  if (hasActiveLaterSessionTurn(messages,turn)) return null;
  const reply = exactDesktopTerminal(messages, turn);
  if (reply?.info.finish !== 'stop' || reply.info.error) return null;
  const text = (reply.parts ?? []).filter(part => part.type === 'text' && !part.synthetic && !part.ignored)
    .map(part => part.text).join('');
  return text.trim() ? {id:reply.info.id, finish:reply.info.finish, completed:reply.info.time.completed, text} : null;
}

export async function reconcileDesktopReply(job, row, {firstMessages, readMessages, readReply, readOutputs, save, caseDir, signal}) {
  const pending = pendingDesktopReplyRecovery(job, row);
  if (!pending) return false;
  const {turn, receipt} = pending;
  const first = successfulDesktopTerminal(firstMessages ?? await readMessages(turn), turn);
  if (!first) return false;
  const visual = await readReply(turn, first.id);
  const visualAt=Date.now();
  if (visual?.userId !== turn.messageID || visual.assistantId !== first.id ||
      visual.stopped !== true || typeof visual.text !== 'string' || !visual.text.trim()) return false;
  const messages = await readMessages(turn);
  const confirmed = successfulDesktopTerminal(messages, turn);
  if (!confirmed || confirmed.id !== first.id || confirmed.finish !== first.finish ||
      confirmed.completed !== first.completed || confirmed.text !== first.text) return false;
  const outputs = await recordResultVerification(row,'迟到对账的产物快照',()=>readOutputs(job.output_dir),signal);
  signal.throwIfAborted();
  await recordResultVerification(row,'迟到对账的引擎回执',()=>observeEngine(messages,turn,save,caseDir),signal);
  signal.throwIfAborted();
  const current = pendingDesktopReplyRecovery(job, row);
  if (current?.turn !== turn || current.receipt.request_id !== receipt.request_id) return false;

  const at = Date.now();
  const original_turn = {status:turn.status, reason:turn.reason, ended_at:turn.ended_at,
    desktop_reply_readback:turn.desktop_reply_readback, cdp_read_timeouts:turn.cdp_read_timeouts,
    last_cdp_read_timeout_at:turn.last_cdp_read_timeout_at, first_visible_observed_at:turn.first_visible_observed_at,
    first_visible_ms:turn.first_visible_ms, visible_text:turn.visible_text};
  retainTranscriptStamp(turn,visual.stamp,'#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(turn.sessionId),first.id);
  turn.final_text_observed_at=visualAt;
  recordDesktopPromptRequest(turn, current.receipt);
  turn.engine_user_message_observed_at ??= at;
  turn.engine_terminal_observed_at ??= at;
  turn.desktop_user_message_observed_at ??= at;
  turn.desktop_session_route_observed_at ??= at;
  turn.submission_correlation = 'http+dom';
  turn.desktop_reply_readback = {status:'confirmed', assistant_id:confirmed.id, ended_at:at, late_confirmed:true};
  turn.desktop_settlement_readback = {at, assistant_id:confirmed.id, finish:confirmed.finish,
    engine_error:false, renderer_confirmed:true};
  Object.assign(turn, {text:confirmed.text, visible_text:visual.text, assistant_message_id:confirmed.id,
    ended_at:at, status:'completed', desktop_submit_state:'settled'});
  if (outputs !== undefined) turn.outputs = outputs;
  delete turn.reason;
  row.flow_recovery = {status:'completed', turnIndex:turn.index, confirmed_at:at,
    elapsed_ms:Math.max(0, at-original_turn.ended_at), original_turn, evidence:{workspaceId:row.workspaceId,
      sessionId:turn.sessionId, messageID:turn.messageID, submitted_message_id:receipt.messageID,
      assistant_id:confirmed.id, finish:confirmed.finish,
      engine_completed_at:confirmed.completed, request_id:receipt.request_id, http_status:receipt.http_status,
      operationId:current.receipt.operationId ?? null, visible_chars:visual.text.length}};
  await save();
  return true;
}

export async function measureDesktopStage(row, name, action) {
  const stage = {name, status:'running', elapsed_ms:null};
  (row.desktop_stages ??= []).push(stage);
  const start = performance.now();
  try {
    const result = await action();
    stage.status = 'completed';
    return result;
  } catch (error) {
    if (error?.blocked) stage.status = 'blocked';
    else if (error?.name === 'TimeoutError' || error?.code === 'CDP_TIMEOUT') stage.status = 'timeout';
    else if (error?.name === 'AbortError') stage.status = 'cancelled';
    else stage.status = 'failed';
    throw error;
  } finally {
    stage.elapsed_ms = Math.round(performance.now() - start);
  }
}

export async function readEngineForPoll(readEngine, route, signal, turn, save) {
  signal.throwIfAborted();
  try {
    return { data: await readEngine(route, signal) };
  } catch (error) {
    signal.throwIfAborted();
    if (!isEngineObservationTimeout(error)) throw error;
    turn.engine_poll_timeouts = (turn.engine_poll_timeouts ?? 0) + 1;
    turn.last_engine_poll_timeout = {
      at: Date.now(), route, ...(error.code ? { code: error.code } : {}),
      ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}),
    };
    await save();
    return null;
  }
}

function clip(value, max=32768) {
  if (typeof value !== 'string') return value;
  return cleanText(value.slice(0,max));
}

function safeInput(obj, depth=0) {
  if (typeof obj === 'string') return clip(obj,8192);
  if (obj == null || typeof obj !== 'object') return obj;
  if (depth > 4) return '[depth limited]';
  if (Array.isArray(obj)) return obj.slice(0,100).map(v=>safeInput(v,depth+1));
  return Object.fromEntries(Object.entries(obj).slice(0,100).map(([k,v]) => [k,
    /token|secret|password|authorization|cookie|^headers$|reasoning|^system$/i.test(k) ? '[REDACTED]' : safeInput(v,depth+1)]));
}

function receiptValue(value) {
  if (Array.isArray(value)) return value.map(receiptValue);
  if (typeof value === 'string') return cleanText(value);
  if (!value || typeof value !== 'object') return value;
  const entries=Object.entries(value).filter(([key])=>!(/reasoning|^system$|system_prompt|^headers$/.test(key.toLowerCase())));
  return Object.fromEntries(entries.map(([k,v])=>[k,/token|secret|authorization|password|cookie/i.test(k)?'[REDACTED]':receiptValue(v)]));
}

function receiptMessage(message) {
  const i=message.info;
  const parts=[];
  for(const p of message.parts??[]){
    if(p.synthetic||p.ignored)continue;
    if(p.type==='text')parts.push({type:p.type,id:p.id,text:cleanText(p.text??'')});
    if(p.type==='tool'){
      const s=p.state??{};
      parts.push({type:p.type,id:p.id,name:p.tool,callId:p.callID,status:s.status,time:s.time,
        input:receiptValue(s.input),output:receiptValue(s.output),error:receiptValue(s.error),
        exitCode:s.metadata?.exitCode??s.metadata?.exit??s.exitCode,childSessionId:s.metadata?.sessionId??s.metadata?.sessionID});
    }
    if(p.type==='file')parts.push({type:p.type,id:p.id,filename:p.filename,mime:p.mime});
  }
  return {id:i.id,role:i.role,parentID:i.parentID,sessionId:i.sessionID,model:i.modelID,provider:i.providerID,
    modelCallId:i.modelCallId??i.modelCallID,traceId:i.traceId,spanId:i.spanId,time:i.time,tokens:i.tokens,
    finish:i.finish,error:receiptValue(i.error),parts};
}

function capturedTools(answers, turn) {
  return answers.flatMap(({info,parts}) => (parts ?? []).filter(p=>p.type==='tool').map(p=>{
    const state=p.state ?? {}, meta=state.metadata ?? {};
    const output = typeof state.output === 'string' ? state.output : undefined;
    return {
      name:p.tool, callId:p.callID, partId:p.id, status:state.status, time:state.time,
      owner_sessionId:info.sessionID ?? turn.sessionId, owner_messageID:turn.messageID,
      assistant_message_id:info.id, input:safeInput(state.input), output:clip(output),
      output_chars:output?.length, output_truncated:output && output.length>32768 || undefined,
      error:clip(state.error,2048), exitCode:meta.exitCode ?? meta.exit ?? state.exitCode,
      childSessionId:meta.sessionId ?? meta.sessionID,
      modelCallId:info.modelCallId ?? info.modelCallID,traceId:info.traceId ?? p.traceId,spanId:p.spanId
    };
  }));
}

// Keep the most recent observed state even when the engine fails before a final UI response.
export async function observeEngine(messages, turn, save, caseDir) {
  const sameSession=({info})=>info?.sessionID==null || info.sessionID===turn.sessionId;
  const answers=messages.filter(m=>sameSession(m) && m.info?.role==='assistant' && !m.info.summary && m.info.parentID===turn.messageID);
  const user=messages.find(m=>sameSession(m) && m.info?.role==='user' && m.info.id===turn.messageID);
  if(!user&&!answers.length)return;
  // The original terminal snapshot may be unchanged when a new user starts.
  // Check before the snapshot deduplication and before allowing a transition.
  if(user && hasActiveLaterSessionTurn(messages,turn))turn.later_session_turn_pending=true;
  else if(user)delete turn.later_session_turn_pending;
  const observedAt=Date.now();
  const receipt={
    sessionId:turn.sessionId,messageID:turn.messageID,
    messages:[...(user?[user]:[]),...answers].map(receiptMessage)
  };
  const checksum=createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  if (turn.last_snapshot_sha256===checksum) return;
  const suffix=turn.retry_recovery?.first_engine_receipt || turn.submitted_message_id
    ? '-recovery-engine.json' : '-engine.json';
  const engineReceipt='turns/'+String(turn.index).padStart(2,'0')+suffix;
  await saveJson(path.join(caseDir,engineReceipt),receipt);
  Object.assign(turn,{engine_receipt:engineReceipt,last_snapshot_sha256:checksum,engine_observed_at:observedAt});
  if(user)turn.engine_user_message_observed_at??=observedAt;
  if(!turn.submitted_message_id && exactDesktopUser(messages,turn)){
    turn.engine_user_binding??={sessionId:turn.sessionId,messageID:turn.messageID,observedAt};
  }
  const last=answers.at(-1);
  if (user && last?.info.id && Number.isFinite(last.info.time?.completed) &&
      (last.info.error || (last.info.finish && !['tool-calls','unknown'].includes(last.info.finish)))) {
    const previous=turn.steps?.at(-1);
    if (turn.assistant_message_id!==last.info.id || previous?.time?.completed!==last.info.time.completed ||
        previous?.finish!==last.info.finish) turn.engine_terminal_observed_at=observedAt;
    else turn.engine_terminal_observed_at??=observedAt;
    if (!last.info.error && ['waiting','tracking'].includes(turn.retry_recovery?.status)) {
      turn.retry_recovery.status='completed';
      turn.retry_recovery.completed_at=observedAt;
    }
  } else {
    delete turn.engine_terminal_observed_at;
  }
  if(!last){await save();return;}
  const snapshot={
    steps:answers.map(({info})=>({id:info.id,model:info.modelID,provider:info.providerID,
      modelCallId:info.modelCallId??info.modelCallID,traceId:info.traceId,spanId:info.spanId,finish:info.finish,tokens:info.tokens,time:info.time})),
    assistant_message_id:last.info.id,
    text:clip((last.parts??[]).filter(p=>p.type==='text'&&!p.synthetic&&!p.ignored).map(p=>p.text).join('')),
    tools:capturedTools(answers,turn), engine_error:safeInput(last.info.error)
  };
  Object.assign(turn,snapshot);
  await save();
}

export function questionAnswerDigest(answers) {
  return createHash('sha256').update(JSON.stringify(answers)).digest('hex');
}

export function createNetworkObserver(onEvent) {
  let active=null;
  let closedAt;
  const requests=new Map();
  // ExtraInfo can precede responseReceived, or arrive after loadingFailed for a 204.
  // Keep only bound submissions, never the headers or body of unrelated requests.
  const recent=new Map();
  function readHeader(tracked,channel,headers) {
    const {row}=tracked;
    const normalized=normalizedHeaders(headers);
    const recovery=recoveryFromHeaders(normalized);
    if(recovery)row.run_recovery=row.run_recovery && row.run_recovery!==recovery?'conflict':recovery;
    const id=normalized[operationIdHeader];
    const state=row.operation_header??={};
    state[channel]=id==null?'absent':validOperationId(id)?'valid':'invalid';
    if(validOperationId(id)){
      if(tracked.receivedId && tracked.receivedId!==id)state.conflict=true;
      tracked.receivedId=id;
    }
    if(row.http_status!==204 || !tracked.verifiedUrl)return;
    if(state.conflict || nonDispatch(row)){
      row.operationId=null;
      row.operation_id_source=null;
    }else if(tracked.receivedId){
      Object.assign(row,{operationId:tracked.receivedId,operation_id_source:'response_header'});
    }
  }
  const normalizedHeaders = headers =>
    Object.fromEntries(Object.entries(headers ?? {}).map(([name,value])=>[name.toLowerCase(),value]));
  function observe(method,p){
    if(method==='Inspector.detached' && p.reason==='target_closed')closedAt=Date.now();
    // The collector extracts only allowed route/frame identifiers; it does not serialize raw CDP payloads.
    onEvent(method,p);
    if (method==='Network.requestWillBeSent') {
      requests.delete(p.requestId);
      recent.delete(p.requestId);
      if (!active) return;
      let url; try{url=new URL(p.request.url);}catch{return;}
      const workspace=/^\/workspace\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1];
      if(url.origin!==active.origin || !active.workspaceIds.includes(workspace)) return;
      const headers=normalizedHeaders(p.request.headers);
      const operationId=headers[operationIdHeader]??null;
      const row={request_id:p.requestId, method:p.request.method, path:url.pathname, workspaceId:workspace,
        sessionId:/\/(ses_[\w-]+)(?:\/|$)/.exec(url.pathname)?.[1],started_at:p.wallTime*1000,
        operationId, operation_id_source:operationId?'request_header':null,
        productRequestId:headers['x-request-id']??null,traceparent:headers.traceparent};
      if(p.request.method==='POST' && /\/(message|prompt_async|reply)$/.test(url.pathname)){
        try{
          const body=JSON.parse(p.request.postData);
          if(typeof body.messageID==='string')row.messageID=body.messageID;
          if(typeof body.model?.providerID==='string' && typeof body.model?.modelID==='string'){
            row.requestedModel={providerID:clip(body.model.providerID,160),modelID:clip(body.model.modelID,160)};
          }
          if(url.pathname.includes('/permission/') && ['once','reject','always'].includes(body.reply))row.permission_reply=body.reply;
          if(/\/mobilecoder\/question\/que_[\w-]+\/reply$/.test(url.pathname) && Array.isArray(body.answers)){
            row.question_answers_sha256=questionAnswerDigest(body.answers);
          }
        }catch{}
      }
      const prompt=row.method==='POST' && row.sessionId && row.path==='/workspace/'+encodeURIComponent(workspace)+
        '/mobilecoder/session/'+encodeURIComponent(row.sessionId)+'/prompt_async';
      requests.set(p.requestId,{row,timestamp:p.timestamp,requestUrl:url.href,prompt,redirected:!!p.redirectResponse});
      active.rows.push(row);
    }else{
      const extra=method==='Network.responseReceivedExtraInfo';
      const tracked=requests.get(p.requestId)??(extra?recent.get(p.requestId):null); if(!tracked)return;
      const {row,timestamp,requestUrl}=tracked;
      if(extra && tracked.prompt && !tracked.redirected && p.statusCode===204) {
        if(tracked.verifiedUrl)readHeader(tracked,'extra',p.headers);
        else {
          const h=normalizedHeaders(p.headers);
          tracked.extra={ [operationIdHeader]:h[operationIdHeader],
            'x-mobilework-run-recovery':h['x-mobilework-run-recovery'],
            'x-openwork-run-recovery':h['x-openwork-run-recovery'] };
        }
      }
      if(method==='Network.responseReceived'){
        let responseUrl; try{responseUrl=new URL(p.response.url);}catch{return;}
        if(responseUrl.href!==requestUrl)return;
        row.http_status=p.response.status;
        // Anchor the CDP monotonic response clock to the same request's wall time.
        if(Number.isFinite(timestamp) && Number.isFinite(p.timestamp) &&
          Number.isFinite(row.started_at) && p.timestamp>=timestamp){
          row.response_at=row.started_at+(p.timestamp-timestamp)*1000;
        }
        const workspace='/workspace/'+encodeURIComponent(row.workspaceId);
        const prompt=row.method==='POST' && row.sessionId &&
          row.path===workspace+'/mobilecoder/session/'+encodeURIComponent(row.sessionId)+'/prompt_async';
        const sessions=row.method==='GET' && row.path===workspace+'/sessions' && row.http_status===200;
        const permission=row.method==='POST' && row.permission_reply &&
          row.path.startsWith(workspace+'/mobilecoder/permission/') &&
          /^\/[^/]+\/reply$/.test(row.path.slice((workspace+'/mobilecoder/permission').length));
        if(prompt && row.http_status===204){
          tracked.verifiedUrl=true;
          if(tracked.extra)readHeader(tracked,'extra',tracked.extra);
          readHeader(tracked,'response',p.response.headers);
        }else if(sessions || (permission && row.http_status>=200 && row.http_status<300)){
          const header=normalizedHeaders(p.response.headers)[operationIdHeader];
          if(validOperationId(header))Object.assign(row,{operationId:header,operation_id_source:'response_header'});
        }
      }
      if(method==='Network.loadingFailed'){
        row.error=clip(p.errorText,200);
        if(p.canceled===true)row.canceled=true;
      }
      if(method==='Network.loadingFinished'||method==='Network.loadingFailed'){
        if(tracked.prompt && row.http_status===204){
          recent.set(p.requestId,tracked);
          if(recent.size>64)recent.delete(recent.keys().next().value);
        }
        row.finished_at=Date.now();row.transferred_bytes=p.encodedDataLength;requests.delete(p.requestId);
      }
    }
  }
  function reset() {
    active=null;
    for (const [requestId,{row}] of requests) {
      if (row.method!=='POST' || !row.sessionId || !row.messageID || !row.path.endsWith('/prompt_async')) {
        requests.delete(requestId);
      }
    }
  }
  return {observe,scope(origin,workspaceIds,rows){reset();active={origin,workspaceIds,rows};},reset,
    get closedAt(){return closedAt;},attached(){closedAt=undefined;}};
}
