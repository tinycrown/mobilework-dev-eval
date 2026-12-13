import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { evaluate } from './lib-cdp.mjs';
import { exactDesktopTerminal, questionAnswerDigest } from './dev-observation.mjs';
import { driveQuestionPanel } from './question-panel.mjs';

const nextProbe=new WeakMap();

export function replyRequests(network, workspaceId, id) {
  const base='/workspace/'+encodeURIComponent(workspaceId)+'/mobilecoder/question/'+id;
  return network.filter(n=>n.workspaceId===workspaceId && n.method==='POST' &&
    (n.path===base+'/reply' || n.path===base+'/reject'));
}

// The tool can finish before CDP receives the HTTP response. Reconcile again at case close.
export function reconcileQuestionReplies(turn,workspaceId,network) {
  for (const event of turn.question_events ?? []) {
    const auto=event.first_option;
    if (!auto?.submitted_at) continue;
    const replies=replyRequests(network,workspaceId,event.questionId);
    if (replies.length!==1) {
      if (replies.length>1) auto.status='ambiguous';
      else if (event.status!=='waiting') auto.status='unconfirmed';
      continue;
    }
    const [r]=replies;
    auto.request_id=r.request_id;
    auto.http_status=r.http_status ?? null;
    auto.matched=r.question_answers_sha256 ? r.question_answers_sha256===auto.expected_sha256 : null;
    if (!Number.isFinite(r.started_at) || r.started_at<auto.submitted_at) auto.status='unconfirmed';
    else if (r.path.endsWith('/reject') || auto.matched===false || r.http_status>=400 || event.status==='error') auto.status='failed';
    else if (r.http_status===200 && auto.matched===true && event.status==='completed') auto.status='confirmed';
    else if (r.error || event.status!=='waiting') auto.status='unconfirmed';
  }
}

export async function readSessionQuestions(context, turn, signal) {
  const {ws,readEngine}=context;
  const session=await readEngine('/session/'+encodeURIComponent(turn.sessionId),signal);
  if (session?.id!==turn.sessionId || !session.directory || !path.isAbsolute(session.directory)) return;
  const [root,directory]=await Promise.all([realpath(ws.path),realpath(session.directory)]);
  const rel=path.relative(root,directory);
  if (path.isAbsolute(rel) || rel==='..' || rel.startsWith('..'+path.sep)) return;
  const route='/question?'+new URLSearchParams({directory:session.directory});
  const pending=await readEngine(route,signal);
  if (Array.isArray(pending)) return {route,pending};
}

// The panel carries no request ID. Only act on a single pending request that belongs
// to this workspace, user turn, assistant message and tool call.
export async function findPendingQuestion(context, turn, event, signal) {
  const list=await readSessionQuestions(context,turn,signal);
  if (list?.pending.length!==1) return;
  const {route,pending}=list;
  const [request]=pending;
  if (request?.sessionID!==turn.sessionId || request.tool?.messageID!==event.messageID ||
      request.tool?.callID!==event.callID || !/^que_[\w-]+$/.test(request.id) ||
      (request.expiresAt!=null && !(request.expiresAt>Date.now()))) return;
  return {request,route};
}

function pages(questions) {
  if (!Array.isArray(questions) || !questions.length) return;
  const result=[];
  for (const q of questions) {
    if (typeof q?.question!=='string' || !q.question.trim() || q.header==='自动化任务' ||
        !Array.isArray(q.options) || !q.options.length) return;
    const labels=q.options.map(o=>o?.label);
    if (labels.some(s=>typeof s!=='string' || !s.trim()) || new Set(labels).size!==labels.length) return;
    result.push({question:q.question, multiple:q.multiple===true, options:labels.map(label=>({label}))});
  }
  return result;
}

async function answerFirst(context, turn, event, input, signal) {
  const {ws,network=[],client}=context;
  const auto=event.first_option ??= {status:'waiting',page:0,selected:[]};
  if (auto.status!=='waiting' || Date.now() < (nextProbe.get(auto) ?? 0)) return;
  nextProbe.set(auto,Date.now()+1000);
  let request;
  try { request=(await findPendingQuestion(context,turn,event,signal))?.request; }
  catch {
    signal.throwIfAborted();
    auto.reason='lookup-unavailable';
    nextProbe.set(auto,Date.now()+3000);
    return;
  }
  if (!request) { auto.reason='request-not-bound'; return; }
  if (event.questionId && event.questionId!==request.id) {
    Object.assign(auto,{status:'manual',reason:'request-changed'}); return;
  }
  event.questionId=request.id;
  const questions=pages(request.questions);
  if (!questions || JSON.stringify(questions)!==JSON.stringify(pages(input))) {
    Object.assign(auto,{status:'manual',reason:questions?'question-mismatch':'no-safe-choice'}); return;
  }
  const digest=questionAnswerDigest(questions.map(q=>[q.options[0].label]));
  if ((auto.expected_sha256 && auto.expected_sha256!==digest) || replyRequests(network,ws.id,request.id).length) {
    Object.assign(auto,{status:'manual',reason:'changed-or-already-answered'}); return;
  }
  auto.expected_sha256=digest;
  auto.total=questions.length;
  const route='#/workspace/'+encodeURIComponent(ws.id)+'/session/'+encodeURIComponent(turn.sessionId);
  const index=auto.page, question=questions[index];
  const action=auto.selected.length>index ? 'send' : 'select';
  const args={route,index,total:questions.length,question,action};
  let result;
  const startedAt=Date.now();
  try {
    // Never replay a mutating evaluation on timeout. It may have submitted successfully.
    result=await evaluate(client,'('+driveQuestionPanel.toString()+')('+JSON.stringify(args)+')',{signal});
  } catch {
    auto.status='unconfirmed';
    auto.reason='click-unconfirmed';
    if (index===questions.length-1 && (!question.multiple || action==='send')) auto.submitted_at=startedAt;
    signal.throwIfAborted();
    return;
  }
  if (result?.status!=='clicked') {
    auto.reason=result?.status ?? 'click-unconfirmed';
    if (!result?.status || ['user-input','invalid-action'].includes(result.status)) auto.status='manual';
    return;
  }
  delete auto.reason;
  nextProbe.delete(auto);
  if (action==='select') auto.selected.push(1);
  if (question.multiple && action==='select') return;
  auto.page++;
  if (auto.page===questions.length) {
    auto.submitted_at=result.clicked_at ?? startedAt;
    auto.status='submitted';
  }
}

export async function observeQuestions(context,turn,messages,signal,deadline) {
  const sid=turn.sessionId;
  const parts=messages.filter(({info})=>info?.role==='assistant' && info.id && info.sessionID===sid && info.parentID===turn.messageID)
    .flatMap(({info,parts})=>(parts??[]).filter(p=>p.type==='tool' && p.tool==='question' && p.callID)
      .map(p=>({callID:p.callID,messageID:info.id,status:p.state?.status,input:p.state?.input?.questions})));
  if (!parts.length && !turn.question_events?.length) return;
  const before=JSON.stringify(turn.question_events);
  const events=turn.question_events ??= [];
  const running=[];
  for (const part of parts) {
    let ev=events.find(e=>e.callID===part.callID && e.messageID===part.messageID);
    if (!ev) {
      ev={callID:part.callID,messageID:part.messageID,userMessageID:turn.messageID,detected_at:Date.now(),status:'waiting'};
      events.push(ev);
    }
    if (['pending','running'].includes(part.status) && ev.status==='waiting') running.push({ev,part});
    else if (['completed','error'].includes(part.status) && ev.status!==part.status) {
      ev.status=part.status;
      ev.resolved_at=Date.now();
      ev.elapsed_ms=ev.resolved_at-ev.detected_at;
    }
  }
  // A partial snapshot cannot cancel the timer. Only a live tool part can drive a click.
  const waiting=events.find(e=>e.status==='waiting' && e.userMessageID===turn.messageID &&
    e.callID===turn.pending_question?.callID && e.messageID===turn.pending_question?.messageID);
  const active=exactDesktopTerminal(messages,turn) ? undefined :
    running.sort((a,b)=>a.ev.detected_at-b.ev.detected_at)[0] ?? (waiting && {ev:waiting});
  deadline?.observe(active?.ev);
  if (!active) delete turn.pending_question;
  else {
    const {ev,part}=active;
    turn.pending_question={callID:ev.callID,messageID:ev.messageID,detected_at:ev.detected_at};
    const latest=messages.findLast(({info})=>info?.role==='user' && info.sessionID===sid);
    if (context.questionMode==='first' && running.length===1 && part?.status==='running' && part.input &&
        ev.status==='waiting' && latest?.info.id===turn.messageID && context.ws.id===context.row.workspaceId &&
        !turn.later_session_turn_pending && turn.submission_correlation!=='ambiguous-http' && turn.status==='running') {
      await answerFirst(context,turn,ev,part.input,signal);
    }
  }
  reconcileQuestionReplies(turn,context.ws.id,context.network??[]);
  if (before!==JSON.stringify(events)) await context.save();
}
