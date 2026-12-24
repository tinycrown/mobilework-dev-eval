import { setTimeout as sleep } from 'node:timers/promises';
import { evaluate, evaluateReadOnly } from './lib-cdp.mjs';
import { exactDesktopTerminal, observeEngine, pendingDesktopReplyRecovery } from './dev-observation.mjs';
import { findAcceptedPromptRequest, findPromptReceipt } from './submission-receipt.mjs';
import { findPendingQuestion, observeQuestions, replyRequests } from './question-assist.mjs';

// The deadline belongs to a question call, not a poll, a page or the entire case.
// Interrupt reads and sleeps too. An engine that stops responding must not consume 1800s.
export function questionDeadline(turn,parent,seconds=60,{latePoll=false}={}) {
  const controller=new AbortController();
  const signal=AbortSignal.any([parent,controller.signal]);
  let active,timer;
  function recordTimeout(source) {
    if (!active || active.status!=='waiting' || turn.question_timeout) return;
    const now=Date.now();
    active.timed_out_at=now;
    active.elapsed_ms=now-active.detected_at;
    turn.question_timeout={source,seconds,at:now,detected_at:active.detected_at,callID:active.callID,messageID:active.messageID};
  }
  function caseExpired() {
    if (!latePoll && parent.reason?.name==='TimeoutError') recordTimeout('case');
  }
  parent.addEventListener('abort',caseExpired,{once:true});
  function observe(event) {
    if (signal.aborted || event===active) return;
    clearTimeout(timer);
    active=event;
    if (!event) return;
    const expire=()=>{
      if (signal.aborted || active!==event || event.status!=='waiting') return;
      recordTimeout('question');
      const message='追问等待达到 '+seconds+' 秒，尚未观察到原工具结束（等待追问输入）';
      controller.abort(Object.assign(Error(message),{name:'TimeoutError',code:'QUESTION_INPUT_TIMEOUT'}));
    };
    const remaining=event.detected_at+seconds*1000-Date.now();
    if (remaining<=0) expire();
    else timer=setTimeout(expire,remaining);
  }
  return {signal,observe,latePoll,dispose(){
    clearTimeout(timer);
    parent.removeEventListener('abort',caseExpired);
  }};
}

// During settlement each poll has a short transport deadline. Only the original
// question's detected_at determines its deadline across those polls.
export async function observeLateQuestions(context,turn,messages,signal) {
  const {row,ws,job,network}=context;
  if (job.special_driver || job.scenario_id || row.status!=='timeout' || turn.status!=='timeout' ||
      row.workspaceId!==ws.id || !turn.submit_request_id || turn.retry_recovery || turn.later_session_turn_pending ||
      !turn.desktop_user_message_observed_at || !turn.engine_user_message_observed_at ||
      pendingDesktopReplyRecovery(job,row)?.turn!==turn ||
      findAcceptedPromptRequest(network,ws.id,turn)?.request_id!==turn.submit_request_id) return;
  const latest=messages.findLast(m=>m.info?.role==='user')?.info;
  if (latest?.id!==turn.messageID || latest.sessionID!==turn.sessionId) return;
  signal.throwIfAborted();
  const clock=questionDeadline(turn,signal,context.questionTimeoutSeconds,{latePoll:true});
  try {
    await observeQuestions(context,turn,messages,clock.signal,clock);
  } catch (error) {
    if (clock.signal.reason?.code!=='QUESTION_INPUT_TIMEOUT') throw error;
  } finally {
    clock.dispose();
  }
  if (turn.question_timeout && !signal.aborted) {
    await context.save();
    await cleanupQuestion({...context,turn,signal});
  }
}

// Serialized into the renderer. Never use the ordinary session stop button to
// cancel an unidentified card, a different task, or a user's unfinished reply.
export function questionSurface(route,workspaceId,userId,questions) {
  const visible=selector=>[...document.querySelectorAll(selector)].filter(el=>
    el.getClientRects().length && !el.closest('[aria-hidden="true"],[hidden],[inert]'));
  if (location.hash.split('?')[0]!==route || (localStorage.getItem('mobilework.react.activeWorkspace') ?? localStorage.getItem('openwork.react.activeWorkspace'))!==workspaceId ||
      visible('[data-session-messages="true"] [data-message-role="user"][data-message-id]').at(-1)?.dataset.messageId!==userId ||
      visible('[data-permission-request-id],[data-sandbox-approval-id],[data-testid="sandbox-approval-panel"],[role="dialog"],dialog[open]').length)
    return 'unverified';
  const panels=visible('div[class*="--mw-question-panel-border"]');
  if (!questions) return !panels.length && !visible('button[aria-label="停止"],button[aria-label="Stop"]').length ? 'clear' : 'pending';
  if (panels.length!==1) return 'unverified';
  const [panel]=panels;
  // A person may already have supplied earlier answers, even if this page is blank.
  const prev=panel.querySelector('button[aria-label="上一题"],button[aria-label="Previous"]');
  const next=panel.querySelector('button[aria-label="下一题"],button[aria-label="Next"]');
  if (!questions.length || (questions.length===1 ? prev || next :
      !prev?.disabled || !next || next.disabled || prev.nextElementSibling?.textContent.trim()!=='1/'+questions.length))
    return 'unverified';
  const title=panel.querySelector(':scope > div:first-child > div:first-child > span')?.firstChild?.nodeValue;
  const labels=[...panel.querySelectorAll('button > span:nth-child(2)')].map(s=>s.textContent);
  if (!title || questions[0].question!==title || JSON.stringify(questions[0].options)!==JSON.stringify(labels)) return 'unverified';
  if ([...panel.querySelectorAll('input,textarea')].some(el=>el.value || el===document.activeElement) ||
      panel.querySelector('button > span:first-child svg.lucide-check')) return 'user-input';
  const stops=visible('button[aria-label="停止本次任务"],button[aria-label="Stop this task"]');
  if (stops.length!==1 || !panel.contains(stops[0]) || stops[0].disabled ||
      !stops[0].checkVisibility({opacityProperty:true,visibilityProperty:true})) return 'unverified';
  stops[0].click();
  return 'requested';
}

export async function cleanupQuestion({turn,ws,network,client,readEngine,signal,save,caseDir}) {
  const expired=turn.question_timeout;
  if (!expired || turn.question_cleanup) return;
  const cleanup=turn.question_cleanup={status:'unverified'};
  const ev=turn.question_events?.find(q=>q.callID===expired.callID && q.messageID===expired.messageID);
  if (!ev || ev.status!=='waiting' || ev.first_option?.submitted_at || ev.first_option?.status==='unconfirmed' ||
      ev.first_option?.reason==='user-input' || turn.later_session_turn_pending || turn.submission_correlation==='ambiguous-http' ||
      !turn.submit_request_id || findPromptReceipt(network,ws.id,turn)?.request_id!==turn.submit_request_id) return;
  const pending=await findPendingQuestion({ws,readEngine},turn,ev,signal);
  if (!pending || (ev.questionId && ev.questionId!==pending.request.id)) return;
  const {request,route}=pending;
  ev.questionId=cleanup.questionId=request.id;
  const base='/session/'+encodeURIComponent(turn.sessionId);
  const messages=()=>readEngine(base+'/message',signal);
  const originalLatest=items=>items.findLast(m=>m.info?.role==='user' && m.info.sessionID===turn.sessionId)?.info.id===turn.messageID;
  const before=await messages();
  const assistant=before.findLast(m=>m.info?.role==='assistant' && m.info.sessionID===turn.sessionId && !m.info.summary);
  if (!originalLatest(before) || assistant?.info.id!==ev.messageID || assistant.info.parentID!==turn.messageID ||
      exactDesktopTerminal(before,turn) || !assistant.parts?.some(p=>p.type==='tool' && p.tool==='question' &&
        p.callID===ev.callID && p.state?.status==='running') || replyRequests(network,ws.id,request.id).length) return;
  const args=['#/workspace/'+encodeURIComponent(ws.id)+base,ws.id,turn.messageID];
  const probe=questions=>'('+questionSurface.toString()+')('+[...args,questions].map(x=>JSON.stringify(x)).join(',')+')';
  const questions=request.questions.map(q=>({question:q.question,options:(q.options??[]).map(o=>o.label)}));
  cleanup.attempted_at=Date.now();
  cleanup.status=await evaluate(client,probe(questions),{signal});
  if (cleanup.status!=='requested') return;
  turn.stop_requested=true;
  await save();
  // Clicking stop is not a terminal. Require the original aborted assistant,
  // no remaining request on that session, and the card gone from the same UI.
  for (let i=0;i<10;i++) {
    await sleep(300,undefined,{signal});
    const after=await messages();
    const terminal=exactDesktopTerminal(after,turn);
    if (!originalLatest(after)) return;
    if (terminal?.info.id!==ev.messageID || terminal.info.error?.name!=='MessageAbortedError') continue;
    const remaining=await readEngine(route,signal);
    if (!Array.isArray(remaining) || remaining.some(q=>q.sessionID===turn.sessionId)) continue;
    if (await evaluateReadOnly(client,probe(null),{signal})!=='clear') continue;
    await observeEngine(after,turn,save,caseDir);
    cleanup.status='confirmed';
    cleanup.confirmed_at=Date.now();
    ev.status='aborted';
    ev.resolved_at=cleanup.confirmed_at;
    delete turn.pending_question;
    turn.desktop_submit_state='settled';
    return;
  }
}
