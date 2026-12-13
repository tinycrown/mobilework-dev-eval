import {findAcceptedPromptRequest,findPromptReceipt} from './submission-receipt.mjs';

// This function is serialized into the renderer. Only inspect the current transcript.
export function failureSurface(route, messageId) {
  if (location.hash.split('?')[0] !== route) return null;
  const visible = selector => [...document.querySelectorAll(selector)]
    .filter(node => node.getClientRects().length && !node.closest('[aria-hidden="true"]'));
  const users = visible('[data-session-messages="true"] [data-message-role="user"][data-message-id]');
  if (users.at(-1)?.dataset.messageId !== messageId) return null;
  const pending = visible('[data-permission-request-id],[data-testid="sandbox-approval-panel"]')[0];
  const cards = visible('[data-error-code][data-failure-state="failure"][data-failure-identity]')
    .filter(node => !node.closest('[data-mw-unsubmitted-prompt]'));
  const card = cards.length === 1 ? cards[0] : null;
  return {
    pending: !pending ? null : pending.dataset.testid === 'sandbox-approval-panel'
      ? {kind:'sandbox',requestId:pending.dataset.sandboxApprovalId ?? null,sessionId:pending.dataset.sandboxSessionId ?? null}
      : {kind:'permission',requestId:pending.dataset.permissionRequestId ?? null},
    stopped: !visible('button[aria-label="停止"],button[aria-label="Stop"]').length,
    failure: card && /^MW\d{9}$/.test(card.dataset.errorCode) ? {
      code:card.dataset.errorCode, identity:card.dataset.failureIdentity,
      resend:!!card.querySelector('button[data-session-failure-action="resend"]'),
    } : null,
  };
}

export function syncRecoveryActions(turn, workspaceId, requests) {
  if (!turn.sessionId || !turn.messageID || !Number.isFinite(turn.submitted_at)) return;
  const prefix = '/workspace/' + encodeURIComponent(workspaceId) + '/run-recovery/' +
    encodeURIComponent(turn.sessionId) + '/' + encodeURIComponent(turn.messageID) + '/';
  const actions = [];
  for (const request of requests) {
    if (request.method !== 'POST' || request.workspaceId !== workspaceId ||
        !(request.started_at >= turn.submitted_at) || !request.path?.startsWith(prefix)) continue;
    const action = request.path.slice(prefix.length);
    if (!['retry-now','force-retry','stop'].includes(action)) continue;
    actions.push({action, requestId:request.request_id, startedAt:request.started_at,
      httpStatus:request.http_status ?? null, responseAt:request.response_at ?? null});
  }
  if (actions.length) turn.recovery_actions = actions;
}

function idleWithoutAssistant(snapshot, turn) {
  if (snapshot?.session?.id !== turn.sessionId || snapshot.status?.type !== 'idle' ||
      !Array.isArray(snapshot.messages)) return false;
  const messages = snapshot.messages.map(message => message.info);
  const latest = messages.findLast(info => info?.role === 'user');
  return latest?.sessionID === turn.sessionId && latest.id === turn.messageID &&
    !messages.some(info => info?.role === 'assistant' && info.parentID === turn.messageID);
}

// Neither an idle snapshot nor a failure card authorizes a second submission.
// Match two quiet snapshots to the same failed worker attempt before closing the turn.
export async function observeFailedAttempt({turn, workspaceId, requests, surface, readFailure, save, signal}) {
  const card = surface?.failure;
  const original = findAcceptedPromptRequest(requests, workspaceId, turn);
  if (!card || card.identity!=='sessionFailed' || surface.pending || !surface.stopped || !original || !turn.engine_user_message_observed_at ||
      turn.submission_correlation === 'ambiguous-http' || original.request_id !== turn.submit_request_id ||
      turn.stop_requested || turn.abortReceipt || turn.assistant_message_id) {
    delete turn.failure_candidate;
    return false;
  }
  if (!turn.first_failure_card) {
    turn.first_failure_card = {...card, observedAt:Date.now()};
    await save();
  }
  syncRecoveryActions(turn, workspaceId, requests);
  const actions = turn.recovery_actions ?? [];
  const latest = actions.at(-1);
  if (actions.some(a=>!a.httpStatus || a.action==='stop' || ![202,404].includes(a.httpStatus))) {
    delete turn.failure_candidate;
    return false;
  }
  const lastRetry = actions.findLast(action => action.httpStatus === 202);
  let cutoff = lastRetry?.startedAt ?? original.started_at;
  let evidence = await readFailure(turn, cutoff, signal);
  signal.throwIfAborted();
  // If a 202 retry-now was later followed by 404 (no active recovery run) and no new worker appears
  // after a 15s quiet grace window, fall back to the original submission cutoff so an already-confirmed
  // worker EPERM settles promptly (~17s) instead of waiting for case + late-recovery timeouts (~366s).
  if ((!evidence?.worker || evidence.worker.startedAt < Math.floor(cutoff)) &&
      lastRetry && latest?.httpStatus === 404 && latest.startedAt >= lastRetry.startedAt) {
    const pairKey = (lastRetry.requestId ?? '') + ':' + (latest.requestId ?? '');
    if (turn.recovery_404_key !== pairKey || !turn.recovery_404_since) {
      turn.recovery_404_key = pairKey;
      turn.recovery_404_since = Date.now();
      delete turn.failure_candidate;
    } else if (Date.now() - turn.recovery_404_since >= 15_000) {
      cutoff = original.started_at;
      evidence = await readFailure(turn, cutoff, signal);
      signal.throwIfAborted();
    }
  } else {
    delete turn.recovery_404_since;
    delete turn.recovery_404_key;
  }
  syncRecoveryActions(turn, workspaceId, requests);
  const worker = evidence?.worker;
  if (!worker || worker.startedAt < Math.floor(cutoff) || !idleWithoutAssistant(evidence.snapshot, turn) ||
      findAcceptedPromptRequest(requests, workspaceId, turn)?.request_id!==original.request_id ||
      turn.recovery_actions?.at(-1)?.requestId !== latest?.requestId ||
      turn.submission_correlation === 'ambiguous-http') {
    delete turn.failure_candidate;
    return false;
  }
  const prev = turn.failure_candidate;
  if (!prev || prev.worker.requestId !== worker.requestId || prev.code !== card.code ||
      prev.recoveryId !== latest?.requestId || prev.identity !== card.identity) {
    turn.failure_candidate = {...card, worker, recoveryId:latest?.requestId, observedAt:Date.now()};
    await save();
    return false;
  }
  if (Date.now() - prev.observedAt < 2000) return false;
  turn.product_failure = {...prev, confirmedAt:Date.now(), snapshot:'idle', assistantCount:0};
  delete turn.failure_candidate;
  turn.desktop_submit_state = 'settled';
  return true;
}

export function productFailureError(turn) {
  const {worker,code} = turn.product_failure;
  const stage = worker.operation === 'session-storage-rename' ? '引擎替换会话存储文件失败' : '引擎处理原请求失败';
  return Object.assign(Error(stage+'（'+worker.code+'，桌面 '+code+'），原轮已确认结束'), {
    code:'ENGINE_PROMPT_FAILED',
  });
}

export function nextObservationDelay(previous, changed) {
  return changed ? 300 : Math.min(2000, Math.ceil(previous * 1.5));
}

// The desktop already fetches the session on navigation. Yield to that read for
// a bounded period, then collect our own receipt even if CDP missed its finish.
export function rendererReadingSession(network, workspaceId, turn, now) {
  if(!turn.sessionId || !workspaceId)return false;
  const root='/workspace/'+encodeURIComponent(workspaceId)+'/';
  const session=encodeURIComponent(turn.sessionId);
  const routes=[root+'sessions/'+session+'/snapshot',root+'sessions/'+session+'/messages',
    root+'mobilecoder/session/'+session+'/message'];
  return network.some(r=>r.method==='GET' && r.workspaceId===workspaceId && r.sessionId===turn.sessionId &&
    r.started_at>=turn.submitted_at && r.started_at<=now && now-r.started_at<4000 &&
    !r.finished_at && !r.error && routes.includes(r.path));
}

export function permissionAttempts(requests,workspaceId,turn,requestId){
  if(!/^(per|prm)_[\w-]+$/.test(requestId??''))return [];
  const path='/workspace/'+encodeURIComponent(workspaceId)+'/mobilecoder/permission/'+requestId+'/reply';
  return requests.filter(r=>r.method==='POST' && r.workspaceId===workspaceId && r.path===path &&
    r.started_at>=turn.submitted_at).map(r=>({requestId:r.request_id,decision:r.permission_reply,
      httpStatus:r.http_status??null,canceled:r.error==='net::ERR_ABORTED',
      elapsedMs:Number.isFinite(r.response_at??r.finished_at)?Math.round((r.response_at??r.finished_at)-r.started_at):null}));
}

// No new approval decision. Stop only a stalled, originally auto-answered tool
// in an isolated QA session when the composer has no ordinary stop button.
export function ownsStalledTool({turn,workspaceId,requests,pending,messages,surface}) {
  const stalled=turn.stalled_approval;
  if(stalled?.kind==='sandbox' || surface?.pending?.kind==='sandbox' || stalled?.permission_mode!=='full' || !stalled.requestId || !turn.submit_request_id ||
      turn.submission_correlation==='ambiguous-http' || turn.stop_requested || turn.abortReceipt ||
      turn.engine_terminal_observed_at || turn.product_failure || !surface?.stopped ||
      surface.pending?.requestId!==stalled.requestId || !Array.isArray(pending) || !Array.isArray(messages) ||
      findPromptReceipt(requests,workspaceId,turn)?.request_id!==turn.submit_request_id ||
      (turn.operationId && findPromptReceipt(requests,workspaceId,turn)?.operationId!==turn.operationId))return false;
  const attempts=permissionAttempts(requests,workspaceId,turn,stalled.requestId);
  if(!attempts.length || !attempts.every(a=>a.canceled && !a.httpStatus && a.decision==='once'))return false;
  const matching=pending.filter(p=>p.sessionID===turn.sessionId);
  const request=matching[0];
  if(matching.length!==1 || request.id!==stalled.requestId || !request.tool?.callID || !request.tool.messageID)return false;
  const user=messages.findLast(m=>m.info?.role==='user')?.info;
  const assistant=messages.findLast(m=>m.info?.role==='assistant');
  return user?.id===turn.messageID && user.sessionID===turn.sessionId && assistant?.info?.sessionID===turn.sessionId &&
    assistant.info.parentID===turn.messageID && assistant.info.id===request.tool.messageID &&
    !assistant.info.time?.completed && assistant.parts?.some(p=>p.type==='tool' && p.callID===request.tool.callID &&
      p.state?.status==='running')===true;
}
