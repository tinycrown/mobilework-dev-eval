import test from 'node:test';
import assert from 'node:assert/strict';
import {matchWaitingCancellation} from '../src/worker-failure.mjs';
import {pendingStartupStop,observeStartupStop} from '../src/desktop-settlement.mjs';
import {desktopTransitionGuard} from '../src/dev-observation.mjs';

const id='01MAE81RXWYM08Y48PXNC2AXQC';
const cancelId='01MAE82RT714YY9P3W7V44XTS4';
function fixture(){
  const line=(at,message,data={},service='session.multi-process-bridge')=>({at,message,service,
    attributes:{sessionID:'ses_a',process_role:'backend',...data}});
  const events=[
    line(1200,'prompt preparation started',{requestID:id}),
    line(33300,'prompt ended',{requestID:id,stage:'waiting',category:'cancelled',error_name:'AbortError'}),
    line(33400,'cancel started',{requestID:cancelId,workerPid:12488,count:0}),
    line(36400,'cancel confirmation failed',{requestID:cancelId}),
    line(36401,'cancel ended',{requestID:cancelId,workerPid:12488}),
    line(36403,'worker recycled',{workerPid:12488}),
    line(36415,'worker exited unexpectedly',{pid:12488},'session.manager'),
  ];
  const turn={index:1,sessionId:'ses_a',messageID:'msg_a',submitted_at:900,submit_request_id:'post',
    status:'timeout',submission_http_status:204,submission_correlation:'http+dom',
    stop_requested:true,stop_attempted_at:33100,desktop_submit_state:'attempted'};
  const post=(request_id,path,started_at,http_status,response_at)=>({method:'POST',sessionId:'ses_a',
    request_id,workspaceId:'ws_a',path:'/workspace/ws_a/'+path,started_at,http_status,response_at});
  const requests=[
    {...post('post','mobilecoder/session/ses_a/prompt_async',1000,204,1250),messageID:'msg_a'},
    post('stop','run-recovery/ses_a/msg_a/stop',33200,202,33230),
    post('abort','mobilecoder/session/ses_a/abort',33201,200,36420),
  ];
  const row={status:'timeout',workspaceId:'ws_a',turns:[turn],workspace_network:requests};
  const snapshot={session:{id:'ses_a'},status:{type:'idle'},messages:[]};
  const surface={stopped:true};
  const args={row,requests,messages:[],signal:new AbortController().signal,
    readEvidence:async (receipt,at)=>({worker:matchWaitingCancellation([events],'ses_a',receipt,at),snapshot,surface})};
  return {row,turn,events,requests,snapshot,surface,args,check:now=>observeStartupStop({...args,now:()=>now})};
}

test('a waiting-stage stop needs a matching cancelled request and two quiet snapshots; timeout remains',async()=>{
  const f=fixture();
  assert.ok(pendingStartupStop(f.row));
  assert.equal(await f.check(37000),false);
  assert.equal(await f.check(38000),false);
  assert.ok(desktopTransitionGuard(f.row.turns,f.row));
  assert.equal(await f.check(39000),true);
  assert.equal(f.turn.startup_stop_settlement.worker.requestId,id);
  assert.equal(f.turn.startup_stop_settlement.worker.workerPid,12488);
  assert.equal(desktopTransitionGuard(f.row.turns,f.row),null);
  assert.equal(f.turn.status,'timeout');
  assert.equal(f.row.status,'timeout');
  assert.equal(f.row.flow_recovery,undefined);
  assert.equal(f.turn.engine_terminal_observed_at,undefined);
});

test('a stop receipt does not settle an active, ambiguous, retried or unconfirmed turn',async()=>{
  for(const mutate of [
    f=>{f.requests[1].path='/workspace/ws_a/run-recovery/ses_a/msg_other/stop';},
    f=>{f.requests.pop();}, f=>{f.events.pop();}, f=>{f.events[5].attributes.workerPid++;},
    f=>{f.events[1].attributes.requestID=cancelId;}, f=>{f.events[1].attributes.stage='running';},
    f=>{f.events.push({...f.events[0],at:38000});},
    f=>{f.events.push({...f.events[0],message:'prompt sent'});},
    f=>{f.requests.push({...f.requests[1],path:f.requests[1].path.replace('stop','retry-now'),request_id:'later'});},
    f=>{f.turn.retry_recovery={status:'waiting'};}, f=>{f.turn.submission_correlation='ambiguous-http';},
    f=>{f.snapshot.status.type='busy';}, f=>{f.snapshot.session.id='ses_other';},
    f=>{f.surface.pending={kind:'permission'};}, f=>{f.surface.stopped=false;},
    f=>{f.args.messages.push({info:{role:'user',id:'msg_new'}});},
    f=>{f.snapshot.messages.push({info:{role:'assistant',parentID:'msg_a'}});},
  ]) {
    const f=fixture();
    assert.equal(await f.check(37000),false);
    mutate(f);
    assert.equal(await f.check(39000),false,String(mutate));
    assert.equal(f.turn.startup_stop_candidate,undefined);
    assert.ok(desktopTransitionGuard(f.row.turns,f.row));
  }
});

test('do not splice a cancelled prompt and a worker exit across backend files',()=>{
  const {events,requests}=fixture();
  assert.equal(matchWaitingCancellation([events.slice(0,3),events.slice(3)],'ses_a',requests[0],33200),null);
});
