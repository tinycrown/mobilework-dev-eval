import { permissionAttempts } from './desktop-settlement.mjs';
import { exactDesktopUser } from './dev-observation.mjs';
import { findPromptReceipt } from './submission-receipt.mjs';
import { maybeAssistStalledApproval } from './unified-approval.mjs';

// Recovery is read-only by default. This hook runs only for the still-attached
// original QA session, after the caller verified the server and workspace.
export async function checkLateApproval(context,turn,messages,surface,now=Date.now()) {
  const {job,ws,network,save,approvalAssist}=context;
  const pending=surface?.pending;
  const latest=messages?.findLast(m=>m.info?.role==='user' && m.info.sessionID===turn.sessionId);
  const receipt=findPromptReceipt(network,ws.id,turn);
  if (!pending?.requestId || job.permission_mode!=='full' || job.special_driver || job.scenario_id ||
      !receipt || receipt.operationId!==turn.operationId || receipt.request_id!==turn.submit_request_id ||
      turn.status!=='timeout' || turn.stop_requested || turn.abortReceipt || turn.engine_terminal_observed_at ||
      turn.submission_correlation==='ambiguous-http' || turn.later_session_turn_pending ||
      !latest || exactDesktopUser(messages,turn)!==latest) return;
  const kind=pending.kind;
  const events=turn.late_approvals??=[];
  let event=events.find(e=>e.kind===kind && e.requestId===pending.requestId);
  if(!event){
    event={requestId:pending.requestId,kind,detected_at:now,status:'observed'};
    events.push(event);
  }
  event.elapsed_ms=Math.max(0,now-event.detected_at);
  if(kind!=='permission') {
    event.reason='sandbox-observation-only';
    return;
  }
  const attempts=permissionAttempts(network,ws.id,turn,pending.requestId);
  event.attempts=attempts;
  const failed=a=>a.decision==='once' && (a.canceled && !a.httpStatus || a.httpStatus>=400);
  if(attempts.some(failed))event.auto_failed=true;
  if(!approvalAssist){event.reason='assist-disabled';return;}
  const existing=turn.approval_assists?.find(a=>a.requestId===event.requestId);
  if(existing)event.status=existing.clickStatus;
  if(!attempts.length || !attempts.every(failed)) {
    event.reason=attempts.some(a=>a.httpStatus>=200 && a.httpStatus<300)?'http-confirmed':'no-exclusive-failed-auto-reply';
    return;
  }
  if(!existing){
    delete event.reason;
    const action=await maybeAssistStalledApproval({...context,lateApproval:event},turn.sessionId,turn,
      {...pending,elapsedMs:event.elapsed_ms},attempts);
    event.status=action?.clickStatus??'not-assisted';
    if(!action && !event.reason)event.reason='approval-not-bound';
    if(action?.assisted){event.clicked_at=Date.now();await save();return;}
  }
  // Stopping is a separate, stricter operation. The existing cleanup guard
  // rechecks the DOM, current engine tool, receipt and request before abort.
  const since=event.clicked_at??event.detected_at;
  const budget=job.stalled_approval_ms>0?job.stalled_approval_ms:30000;
  if(now-since>=budget && attempts.every(a=>a.canceled && !a.httpStatus) &&
      !turn.approval_cleanup && context.cleanup && surface.stopped){
    turn.stalled_approval={kind,requestId:event.requestId,sessionId:turn.sessionId,
      permission_mode:job.permission_mode,detected_at:event.detected_at,elapsed_ms:event.elapsed_ms,replies:attempts};
    await save();
    await context.cleanup();
    if(turn.approval_cleanup?.status==='confirmed')event.status='stopped';
  }
}
