export const submissionReceiptLabel = '各轮 HTTP 受理回执的操作 ID 与原用户消息对应';
export const validOperationId = value => typeof value === 'string' && /^op_[0-9a-f]{64}$/.test(value);
// Never persist arbitrary response header values. Older servers used the OpenWork spelling.
export function recoveryFromHeaders(headers) {
  const get = key => typeof headers.get === 'function' ? headers.get(key) : headers[key];
  const values = [get('x-mobilework-run-recovery'),get('x-openwork-run-recovery')].filter(v=>v!=null);
  if (!values.length) return null;
  if (new Set(values).size>1) return 'conflict';
  const value=values[0];
  if (typeof value!=='string') return 'unknown';
  if (/^(?:reattached|stopped|paused-(?:permission|question|tool|active-run|interrupted))$/.test(value)) return value;
  return value.startsWith('paused-') ? 'paused-other' : 'unknown';
}

export function nonDispatch(request) {
  return Boolean(request?.run_recovery && request.run_recovery!=='reattached');
}

export function assertPromptDispatch(turn) {
  if (!nonDispatch(turn)) return;
  const reason=turn.run_recovery;
  const state=reason==='stopped'?'STOPPED':reason.startsWith('paused-')?'PAUSED':'UNCONFIRMED';
  const detail={STOPPED:'本轮已停止',PAUSED:'服务暂停投递',UNCONFIRMED:'恢复状态无法确认'}[state];
  throw Object.assign(Error('HTTP 204，'+detail+'（'+reason+'），未计为新投递，未重发'),{
    blocked:true,code:'PROMPT_'+state,
  });
}

const responseOperationId = request => !nonDispatch(request) && !request.operation_header?.conflict && request.operation_id_source === 'response_header' && validOperationId(request.operationId)
  ? request.operationId : null;

export function samePromptOperation(first, second) {
  const id = responseOperationId(first);
  return id !== null && id === responseOperationId(second);
}

// Engine-side retry creates a new user message without a second renderer POST.
// Only a recorded handoff can bind the active reply to an earlier submission.
export function submittedMessageId(turn) {
  if (!turn?.submitted_message_id) return turn?.messageID;
  const retry = turn.retry_recovery;
  return retry?.first_message_id === turn.submitted_message_id &&
    retry.recovery_message_id === turn.messageID ? turn.submitted_message_id : null;
}

export function scopedPromptResponses(requests, workspaceId, turn) {
  const messageId = submittedMessageId(turn);
  if (!workspaceId || !turn?.sessionId || !messageId || !Number.isFinite(turn.submitted_at)) return [];
  const path = '/workspace/' + encodeURIComponent(workspaceId) + '/mobilecoder/session/' +
    encodeURIComponent(turn.sessionId) + '/prompt_async';
  return requests.filter(request => request.workspaceId === workspaceId &&
    request.sessionId === turn.sessionId && request.messageID === messageId &&
    request.method === 'POST' && request.path === path && request.started_at >= turn.submitted_at &&
    request.http_status === 204 && request.request_id);
}

export function findAcceptedPromptRequest(requests, workspaceId, turn) {
  if (turn?.submission_correlation==='ambiguous-http' || nonDispatch(turn)) return null;
  const accepted=scopedPromptResponses(requests,workspaceId,turn).filter(r=>!nonDispatch(r));
  const [first, ...retries]=accepted;
  if (!first || !retries.every(request=>samePromptOperation(first,request))) return null;
  if (turn.submit_request_id && !accepted.some(r=>r.request_id===turn.submit_request_id)) return null;
  return accepted.find(request=>request.request_id===turn.submit_request_id) ?? first;
}

export function findPromptReceipt(requests, workspaceId, turn) {
  const accepted=findAcceptedPromptRequest(requests,workspaceId,turn);
  if (accepted?.run_recovery==='reattached' && !engineUserBound(turn)) return null;
  return accepted && responseOperationId(accepted) ? accepted : null;
}

export function findRoundReceipts(row, expectedRounds) {
  if (!expectedRounds || row.turns?.length !== expectedRounds) return null;
  const receipts = row.turns.map(turn => findPromptReceipt(row.workspace_network ?? turn.network ?? [],
    row.workspaceId, turn));
  if (receipts.some(receipt => !receipt) ||
      new Set(receipts.map(receipt => receipt.operationId)).size !== expectedRounds) return null;
  return receipts;
}

// Only an exact engine user can corroborate delivery. This is not an operation ID
// and must never authorize a mutation or collapse two independent POSTs.
export function engineUserBound(turn) {
  const proof=turn?.engine_user_binding;
  return Boolean(proof && proof.sessionId===turn.sessionId && proof.messageID===submittedMessageId(turn) &&
    proof.messageID && Number.isFinite(proof.observedAt) && proof.observedAt>=turn.submitted_at);
}

export function findReadablePrompt(requests,workspaceId,turn) {
  const strict=findPromptReceipt(requests,workspaceId,turn);
  if (strict) return strict;
  const req=findAcceptedPromptRequest(requests,workspaceId,turn);
  // Missing collection is different from two independent observations of absence.
  if (!req || req.request_id!==turn.submit_request_id || !engineUserBound(turn) ||
      turn.desktop_submit_state==='not-submitted' || operationStatus(req)!=='absent') return null;
  return req;
}

export function operationStatus(req) {
  if (!req) return 'unobserved';
  if (nonDispatch(req)) return 'not-applicable';
  const header=req.operation_header;
  if (header?.conflict) return 'conflict';
  if (responseOperationId(req)) return 'valid';
  if (Object.values(header??{}).includes('invalid')) return 'invalid';
  if ((header?.response==='absent' && header.extra==='absent') ||
      (req.status===204 && header?.direct==='absent')) return 'absent';
  return 'unobserved';
}

export const operationLabels={
  valid:'已采到',absent:'响应未返回',invalid:'响应格式无效',conflict:'回执冲突',
  unobserved:'未完整采集','not-applicable':'不适用',
};

// Evaluate delivery separately from the server's idempotency contract.
// In particular, a request ID, DOM bubble or HTTP 204 alone proves neither.
export function describeSubmission(row,turn) {
  const requests=row.workspace_network ?? turn.network ?? [];
  const scoped=scopedPromptResponses(requests,row.workspaceId,turn);
  const accepted=findAcceptedPromptRequest(requests,row.workspaceId,turn);
  const direct=turn.submit_channel==='desktop-loopback-engine' ? turn.submission_receipt : null;
  const directBound=direct?.status===204 && row.workspaceId && direct.workspaceId===row.workspaceId &&
    direct.sessionId===turn.sessionId && direct.messageID===turn.messageID && !turn.submission_receipt_mismatch;
  const response=accepted ?? (directBound ? direct : scoped.find(r=>r.request_id===turn.submit_request_id) ??
    (scoped.length===1?scoped[0]:null));
  const recovery=response?.run_recovery ?? turn.run_recovery ?? null;
  const denied=nonDispatch(response) || nonDispatch(turn);
  const ambiguous=turn.submission_correlation==='ambiguous-http' || turn.submission_receipt_mismatch ||
    (!accepted && !denied && scoped.length>0);
  const bound=directBound ? direct.engineMessageObserved && turn.engine_user_message_verified_at :
    accepted && accepted.request_id===turn.submit_request_id && engineUserBound(turn);
  const delivery=ambiguous ? 'ambiguous' : denied ? 'not-dispatched' :
    bound ? (recovery==='reattached'?'reattached':'confirmed') : 'unconfirmed';
  const operation=ambiguous?'conflict':denied?'not-applicable':operationStatus(response);
  return {turn:turn.index, delivery, recovery, operation};
}

export const deliveryLabels={
  confirmed:'原消息已投递',reattached:'已接回原轮','not-dispatched':'未确认新投递',
  ambiguous:'归属冲突',unconfirmed:'投递待核验',
};
