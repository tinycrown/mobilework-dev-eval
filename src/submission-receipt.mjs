export const submissionReceiptLabel = '各轮 HTTP 受理回执的操作 ID 与原用户消息对应';
export const validOperationId = value => typeof value === 'string' && /^op_[0-9a-f]{64}$/.test(value);
const responseOperationId = request => request.operation_id_source === 'response_header' && validOperationId(request.operationId)
  ? request.operationId : null;

export function samePromptOperation(first, second) {
  const id = responseOperationId(first);
  return id !== null && id === responseOperationId(second);
}

function acceptedPromptRequests(requests, workspaceId, turn) {
  if (!workspaceId || !turn?.sessionId || !turn.messageID || !Number.isFinite(turn.submitted_at)) return [];
  const path = '/workspace/' + encodeURIComponent(workspaceId) + '/mobilecoder/session/' +
    encodeURIComponent(turn.sessionId) + '/prompt_async';
  return requests.filter(request => request.workspaceId === workspaceId &&
    request.sessionId === turn.sessionId && request.messageID === turn.messageID &&
    request.method === 'POST' && request.path === path && request.started_at >= turn.submitted_at &&
    request.http_status === 204 && request.request_id);
}

export function findAcceptedPromptRequest(requests, workspaceId, turn) {
  const accepted=acceptedPromptRequests(requests,workspaceId,turn);
  const [first, ...retries]=accepted;
  if (!first || !retries.every(request=>samePromptOperation(first,request))) return null;
  return accepted.find(request=>request.request_id===turn.submit_request_id) ?? first;
}

export function findPromptReceipt(requests, workspaceId, turn) {
  const accepted=findAcceptedPromptRequest(requests,workspaceId,turn);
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
