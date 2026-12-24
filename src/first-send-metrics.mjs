import { nonDispatch } from './submission-receipt.mjs';
// DOM timestamps use performance.timeOrigin + performance.now(). CDP wallTime
// is converted to ms by the submit collector. Do not turn invisible phases into zeroes.
const diff=(start,end)=>Number.isFinite(start)&&Number.isFinite(end)?Number((end-start).toFixed(1)):null;
export function summarizeFirstSend(events,turn){
  const start=events.findIndex(e=>e.kind==='click');
  if(start<0||!turn||!Number.isFinite(turn.submitted_at))return {status:'missing-click-or-turn'};
  const click=events[start];
  const skew=diff(turn.submitted_at,click.at);
  const returned=turn.desktop_submit_action_returned_at;
  if(skew < -25 || (Number.isFinite(returned)&&click.at>returned+25))return {status:'unmatched-click'};
  const next=events.slice(start+1).findIndex(e=>e.kind==='click');
  const slice=events.slice(start+1,next<0?undefined:start+1+next);
  const dismiss=slice.find(e=>e.kind==='dismiss');
  const phases=slice.filter(e=>e.kind==='step'&&(!dismiss||e.at<=dismiss.at));
  const steps=phases.map((e,i)=>({
    label:e.label,fromClickMs:diff(click.at,e.at),durationMs:diff(e.at,phases[i+1]?.at??dismiss?.at)
  }));
  const create=turn.create_session_http;
  const accepted=!nonDispatch(turn)&&turn.submission_http_status===204?turn.submission_http_response_at:null;
  const visible=click.visible&&!slice.some(e=>e.kind==='visibility'&&!e.visible&&(!dismiss||e.at<=dismiss.at));
  return {
    // Timing and the strict response-header contract are independent.
    status:!visible?'hidden':!steps.length||!dismiss||!Number.isFinite(accepted)||
      turn.submission_correlation==='ambiguous-http'?'partial':'observed',
    operationIdSource:turn.operation_id_source??null,
    clickAt:click.at,steps,sessionId:turn.sessionId,messageID:turn.messageID,operationId:turn.operationId,
    clickToCreateMs:diff(click.at,create?.started_at),createMs:diff(create?.started_at,create?.response_at),
    createToPromptGapMs:diff(create?.response_at,turn.submission_http_started_at),
    promptTo204Ms:diff(turn.submission_http_started_at,accepted),
    clickTo204Ms:diff(click.at,accepted),acceptedToDismissMs:diff(accepted,dismiss?.at),
    clickToDismissMs:diff(click.at,dismiss?.at),clickToUserVisibleMs:diff(click.at,turn.desktop_user_message_observed_at),
    firstTurnStatus:turn.status,desktopReadback:turn.desktop_reply_readback?.status??null
  };
}
