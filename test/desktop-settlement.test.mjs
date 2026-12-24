import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {failureSurface,observeFailedAttempt,syncRecoveryActions,nextObservationDelay,productFailureError,
  rendererReadingSession,ownsStalledTool,permissionAttempts} from '../src/desktop-settlement.mjs';
import {createNetworkObserver,desktopTransitionGuard} from '../src/dev-observation.mjs';
import {summarizeFlowMetrics} from '../src/flow-metrics.mjs';
import {present} from '../src/report.mjs';

function scenario(){
  const workspaceId='ws_qa',sessionId='ses_x',messageID='msg_y';
  const turn={index:1,sessionId,messageID,submission_http_status:204,submitted_at:100,
    engine_user_message_observed_at:130,submit_request_id:'send',desktop_submit_state:'attempted',status:'running'};
  const requests=[{method:'POST',workspaceId,sessionId,messageID,request_id:'send',started_at:110,response_at:120,http_status:204,
    path:'/workspace/ws_qa/mobilecoder/session/ses_x/prompt_async'}];
  const surface={stopped:true,failure:{code:'MW103050001',identity:'sessionFailed',resend:true}};
  const worker={source:'session.worker-runner',operation:'session-storage-rename',requestId:'w1',code:'EPERM',startedAt:140,endedAt:240};
  const snapshot={session:{id:sessionId},status:{type:'idle'},messages:[{info:{role:'user',sessionID:sessionId,id:messageID}}]};
  const recovery={method:'POST',workspaceId,request_id:'retry',started_at:250,http_status:202,
    path:'/workspace/ws_qa/run-recovery/ses_x/msg_y/retry-now'};
  return {workspaceId,turn,requests,surface,worker,snapshot,recovery,save:async()=>{},
    readFailure:async()=>({worker,snapshot}),signal:new AbortController().signal};
}

test('confirmed worker error releases only its own guard, without fabricating an assistant or a pass',async()=>{
  const s=scenario(),t=s.turn;
  assert.equal(await observeFailedAttempt(s),false);
  assert.equal(await observeFailedAttempt(s),false);
  assert.equal(desktopTransitionGuard([t]).reason,'ENGINE_TERMINAL_UNCONFIRMED');
  t.failure_candidate.observedAt-=2500;
  assert.equal(await observeFailedAttempt(s),true);
  assert.equal(productFailureError(t).code,'ENGINE_PROMPT_FAILED');
  assert.match(productFailureError(t).message,/EPERM/);
  assert.equal(desktopTransitionGuard([t]),null);
  assert.equal(t.assistant_message_id,undefined);
  assert.equal(t.engine_terminal_observed_at,undefined);
  t.status='failed';
  const row={case_id:'OPS-C03',workspaceId:s.workspaceId,turns:[t],workspace_network:s.requests,status:'failed'};
  const info=present(row);
  assert.equal(info.strictPassed,false);
  assert.equal(info.desktopSettlements[0].productFailure.worker.code,'EPERM');
  const m=summarizeFlowMetrics([row]).cases[0].turns[0].stages;
  assert.equal(m.submitToEngineTerminal.status,'failed');
  assert.equal(m.submitToEngineTerminal.durationMs,140);
  assert.equal(m.engineTerminalToDesktopReadback.status,'not-applicable');
});

test('missing, changed or contradictory evidence never settles an accepted prompt',async()=>{
  for(const change of [
    s=>{s.surface=null;},s=>{s.surface.pending={requestId:'per_1'};},s=>{s.surface.stopped=false;},
    s=>{s.surface.failure.identity='composerModelUnavailable';},s=>{s.turn.stop_requested=true;},
    s=>{s.readFailure=async()=>null;},s=>{s.turn.submission_correlation='ambiguous-http';},
    s=>{s.snapshot.status.type='busy';},s=>{s.snapshot.session.id='ses_other';},
    s=>{s.snapshot.messages.push({info:{role:'user',id:'msg_next',sessionID:s.turn.sessionId}});},
    s=>{s.snapshot.messages.push({info:{role:'assistant',parentID:s.turn.messageID}});},
    s=>{s.requests.push({...s.requests[0],request_id:'other'});},s=>{s.requests[0].http_status=500;},
    s=>{s.requests.push({...s.recovery,http_status:null});},s=>{s.requests.push(s.recovery);},
    s=>{s.worker.requestId='w2';},s=>{s.surface.failure.code='MW103050002';},
    s=>{s.readFailure=async()=>{s.requests.push(s.recovery);return s;};},
    s=>{s.readFailure=async()=>{s.requests.push({...s.requests[0],request_id:'second'});return s;};},
  ]){
    const s=scenario();
    await observeFailedAttempt(s);
    s.turn.failure_candidate.observedAt-=2500;
    s.turn.failure_candidate.worker={...s.worker};
    change(s);
    assert.equal(await observeFailedAttempt(s),false,String(change));
    assert.ok(desktopTransitionGuard([s.turn]));
    assert.equal(s.turn.product_failure,undefined);
  }
});

test('recovery is scoped by workspace, session, message and time, and resets the worker cutoff only on 202',async()=>{
  const s=scenario();
  s.requests.push({...s.recovery,method:'OPTIONS'},{...s.recovery,workspaceId:'other'},
    {...s.recovery,path:s.recovery.path.replace('msg_y','msg_other')},{...s.recovery,started_at:10},
    s.recovery,{...s.recovery,request_id:'late',started_at:260,http_status:404});
  syncRecoveryActions(s.turn,s.workspaceId,s.requests);
  assert.deepEqual(s.turn.recovery_actions.map(x=>x.httpStatus),[202,404]);
  let cutoff;
  s.readFailure=async(_turn,after)=>{cutoff=after;return s;};
  assert.equal(await observeFailedAttempt(s),false);
  assert.equal(cutoff,250);
  assert.equal(s.turn.failure_candidate,undefined);
  s.worker={...s.worker,startedAt:251,endedAt:290,requestId:'w2'};
  assert.equal(await observeFailedAttempt(s),false);
  assert.equal(s.turn.failure_candidate.worker.requestId,'w2');
  assert.equal(s.turn.submit_request_id,'send');
});

test('failure card requires exact route and latest visible user, and excludes unsubmitted drafts',()=>{
  const node=dataset=>({dataset,getClientRects:()=>[{}],closest:()=>null,querySelector:()=>({})});
  const user=node({messageId:'msg_y'}),card=node({errorCode:'MW103050001',failureIdentity:'sessionFailed'});
  const env={location:{hash:'#/s?tab=1'},document:{querySelectorAll:sel=>sel.startsWith('[data-session-messages')?[user]:
    sel.startsWith('[data-error-code')?[card]:[]}};
  const read=()=>runInNewContext('('+failureSurface.toString()+')("#/s","msg_y")',env);
  assert.equal(read().failure.code,'MW103050001');
  card.closest=sel=>sel.includes('unsubmitted')?{}:null;
  assert.equal(read().failure,null);
  user.dataset.messageId='msg_next';
  assert.equal(read(),null);
  user.dataset.messageId='msg_y';
  env.location.hash='#/other';
  assert.equal(read(),null);
});

test('target closure survives scope reset until a replacement socket is attached',()=>{
  const network=createNetworkObserver(()=>{});
  network.observe('Inspector.detached',{reason:'replaced_with_devtools'});
  assert.equal(network.closedAt,undefined);
  network.observe('Inspector.detached',{reason:'target_closed'});
  network.reset();
  assert.ok(network.closedAt);
  network.attached();
  assert.equal(network.closedAt,undefined);
});

test('release interrupted card is scoped to the current transcript, workspace and both actions',()=>{
  const route='#/workspace/ws_qa/session/ses_x';
  const node=(innerText,dataset={})=>({innerText,dataset,getClientRects:()=>[{}],closest:()=>null});
  const user=node('',{messageId:'msg_y'}),buttons=[node('继续执行'),node('结束本次执行')],card=node('执行已中断\n中止');
  card.querySelectorAll=()=>buttons;
  let ws='ws_qa',draft='',pending=false;
  const env={location:{hash:route},localStorage:{getItem:()=>ws},document:{querySelectorAll:sel=>
    sel.startsWith('[data-session-messages')?[user]:sel.startsWith('[role="status"]')?[card]:
      sel.startsWith('[contenteditable')?[node(draft)]:sel.startsWith('div[class')&&pending?[node('question')]:[]}};
  const read=()=>runInNewContext('('+failureSurface.toString()+')("'+route+'","msg_y")',env)?.failure;
  assert.equal(read().identity,'sessionInterrupted');
  assert.equal(read().code,null);
  assert.equal(read().resend,false);
  ws='ws_other'; assert.equal(read(),null); ws='ws_qa';
  draft='my draft';assert.equal(read(),null);draft='';
  pending=true;assert.equal(read(),null);pending=false;
  card.closest=()=>({});assert.equal(read(),null);card.closest=()=>null;
  card.innerText='Execution interrupted';assert.equal(read(),null);
  buttons[0].innerText='Continue';buttons[1].innerText='End this run';assert.equal(read().identity,'sessionInterrupted');
  buttons.pop();assert.equal(read(),null);
});

test('contract extraction 204 then retry 202/404: require quiet grace, EPERM and two idle snapshots before releasing',async()=>{
  const s=scenario();
  s.turn.submission_correlation='http+dom';
  s.turn.desktop_user_message_observed_at=126;
  s.surface.failure={identity:'sessionInterrupted',code:null,resend:false};
  s.requests.push(s.recovery,{...s.recovery,request_id:'later',started_at:300,http_status:404});
  s.readFailure=async(_t,after)=>after>s.worker.startedAt?null:s;
  assert.equal(await observeFailedAttempt(s),false);
  assert.equal(s.turn.failure_candidate,undefined);
  s.turn.recovery_404_since-=16000;
  assert.equal(await observeFailedAttempt(s),false);
  assert.ok(s.turn.failure_candidate);
  s.turn.failure_candidate.observedAt-=2200;
  assert.equal(await observeFailedAttempt(s),true);
  assert.equal(desktopTransitionGuard([s.turn]),null);
  assert.match(productFailureError(s.turn).message,/EPERM，桌面显示执行已中断/);
  assert.equal(s.turn.assistant_message_id,undefined);
});

test('interruption by itself, missing worker proof, active retries or competing activity cannot settle',async()=>{
  for(const change of [
    s=>{s.worker.operation='other';},s=>{s.worker.code='OTHER';},s=>{s.worker.source='unknown';},
    s=>{s.turn.pending_question={};},s=>{s.turn.later_session_turn_pending=true;},
    s=>{s.turn.submission_correlation='http';},s=>{s.requests.push(s.recovery);},
    s=>{s.snapshot.status.type='busy';},s=>{s.surface.stopped=false;},
    s=>{s.snapshot.messages.push({info:{role:'assistant',parentID:'msg_y'}});},
  ]){
    const s=scenario();
    Object.assign(s.turn,{submission_correlation:'http+dom',desktop_user_message_observed_at:126});
    s.surface.failure={identity:'sessionInterrupted',code:null,resend:false};
    await observeFailedAttempt(s);
    s.turn.failure_candidate.observedAt-=2500;
    change(s);
    assert.equal(await observeFailedAttempt(s),false,String(change));
    assert.ok(desktopTransitionGuard([s.turn]));
  }
});

test('idle polling backs off with a cap and resumes promptly on a new engine snapshot',()=>{
  let n=300;
  for(let i=0;i<12;i++)n=nextObservationDelay(n,false);
  assert.equal(n,2000);
  assert.equal(nextObservationDelay(n,true),300);
});

test('a fresh in-flight read on this session defers the poll only for its bounded window',()=>{
  const {turn,workspaceId}=scenario();
  const item={workspaceId,method:'GET',sessionId:turn.sessionId,started_at:101,path:'/workspace/ws_qa/sessions/ses_x/snapshot'};
  assert.equal(rendererReadingSession([item],workspaceId,turn,1000),true);
  assert.equal(rendererReadingSession([item],workspaceId,turn,4101),false);
  for(const patch of [{method:'OPTIONS'},{workspaceId:'other'},{sessionId:'other'},{finished_at:900},{error:'cancelled'},{started_at:98}])
    assert.equal(rendererReadingSession([{...item,...patch}],workspaceId,turn,1000),false);
});

test('a canceled auto reply only permits stopping the exact owned tool when no stop button is present',()=>{
  const s=scenario(),id='per_a';
  Object.assign(s.requests[0],{operationId:'op_'+'a'.repeat(64),operation_id_source:'response_header'});
  s.turn.stalled_approval={permission_mode:'full',requestId:id};
  s.surface={pending:{requestId:id},stopped:true};
  s.requests.push({request_id:'x',workspaceId:s.workspaceId,method:'POST',started_at:160,finished_at:3160,
    path:'/workspace/ws_qa/mobilecoder/permission/per_a/reply',error:'net::ERR_ABORTED',permission_reply:'once'});
  s.pending=[{sessionID:s.turn.sessionId,id,tool:{callID:'call_a',messageID:'msg_reply'}}];
  s.messages=[...s.snapshot.messages,{info:{sessionID:s.turn.sessionId,role:'assistant',parentID:s.turn.messageID,id:'msg_reply'},
    parts:[{type:'tool',callID:'call_a',state:{status:'running'}}]}];
  assert.equal(ownsStalledTool(s),true);
  assert.equal(permissionAttempts(s.requests,s.workspaceId,s.turn,id)[0].elapsedMs,3000);
  for(const change of [x=>x.surface.stopped=false,x=>x.surface.pending.requestId='per_b',x=>x.turn.stalled_approval.permission_mode='default',
    x=>x.requests[1].http_status=200,x=>x.requests[1].permission_reply='reject',x=>x.requests[1].error=undefined,
    x=>x.turn.operationId='op_'+'b'.repeat(64),x=>x.turn.engine_terminal_observed_at=450,x=>x.pending[0].tool.callID='other',
    x=>x.messages[1].info.parentID='msg_other',x=>x.messages.push({info:{role:'user',id:'msg_new'}}),x=>x.pending.push(x.pending[0])]){
    const x=structuredClone({turn:s.turn,surface:s.surface,pending:s.pending,messages:s.messages,requests:s.requests,workspaceId:s.workspaceId});
    change(x);
    assert.equal(ownsStalledTool(x),false,String(change));
  }
});
