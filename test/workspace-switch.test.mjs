import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {switchWhileRunning} from '../src/unified-workspace-active.mjs';
import {gradeCase} from '../src/grade.mjs';

const turn = () => ({sessionId:'ses_target',messageID:'usr_target',started_at:Date.now()});
const user = {info:{role:'user',id:'usr_target',sessionID:'ses_target'}};
const answer = () => ({info:{role:'assistant',id:'assistant_target',parentID:'usr_target',
  finish:'stop',time:{completed:Date.now()}},parts:[{type:'text',text:'RUN-A-294'}]});
const endpoint='/session/ses_target/message';

const routeA='#/workspace/a/session/ses_target', routeB='#/workspace/b/session';
const foreignRoute='#/workspace/foreign/session';
const operationIds={a:'op_'+'a'.repeat(64),b:'op_'+'b'.repeat(64)};

async function workspaceGrade(fixture){
  const job={case_id:'INT-04',run_id:'sample',prompts:['运行中切换工作区'],inputs:[]};
  const row={...fixture.context.row,case_id:job.case_id,run_id:job.run_id,status:'completed',workspaceId:'a',
    turns:[{...fixture.t,status:'completed',assistant_message_id:'assistant_target',visible_text:'RUN-A-294',tools:[]}]};
  return gradeCase(job,row);
}

function workspaceFixture({peerTimeouts=0,leaveOnTimeout=false,backgroundError,readyTimeouts=0,
  cancelOnPeer,cancelOnCleanupRead=false,cancelBeforeReturn=false,returnActionTimeout=false,
  browserReceipts=true,brokenLists=false,staleBinding=false,misplacedSession=false,holdRestoreList}={}) {
  const network=[],routes=[],listReads=[],cleanupCalls=[];
  const campaign = new AbortController(), task = new AbortController();
  const signal = AbortSignal.any([campaign.signal,task.signal]);
  const deadlineError = new DOMException('case deadline elapsed','TimeoutError');
  const cancelled = Error('campaign stopped');
  const cdpTimeout = (method, message) => Object.assign(Error(message),{name:'TimeoutError',code:'CDP_TIMEOUT',method});
  let route=routeA, activeWorkspace='a', draftWorkspace=null, reads=0, peerProbes=0, returnWrites=0;
  const location={get hash(){return route;}};
  const localStorage={getItem:key=>key.endsWith('activeWorkspace')?activeWorkspace:draftWorkspace};
  function click(id){
    assert.ok(reads >= 3);
    const value=id==='a'?routeA:routeB;
    route=value;routes.push(value);
    if (!staleBinding || id==='a') {
      activeWorkspace=id;
      draftWorkspace=id==='b'?id:null;
    }
    if(id==='a')returnWrites++;
    const req={method:'GET',workspaceId:id,path:'/workspace/'+id+'/sessions',started_at:Date.now(),
      http_status:200,finished_at:Date.now()};
    network.push({...req,request_id:'refresh-'+id,operationId:operationIds[id],operation_id_source:'request_header'});
    if(browserReceipts)network.push({...req,request_id:id,operationId:operationIds[id],operation_id_source:'response_header'});
  }
  const visible={getClientRects:()=>[{}],closest:()=>null};
  const entry=id=>({...visible,getAttribute:()=>null,click:()=>click(id)});
  const document={
    getElementById(id){
      assert.ok(['a','b'].includes(id));
      return {
        closest:()=>true,
        querySelector(selector){
          if(id==='b'){
            assert.match(selector,/workspace-row-header/);
            return entry('b');
          }
          assert.equal(selector,'#ses_target');
          return {querySelector(selector){
            assert.match(selector,/menu-sub-button/);
            return entry('a');
          }};
        },
      };
    },
    querySelector(selector){
      if(selector.includes('data-home-guide'))return visible;
      return null;
    },
    querySelectorAll(selector){
      assert.match(selector,/^\[data-session-messages="true"\].*\[data-message-id=/);
      return misplacedSession && selector.includes('data-message-role="user"')?[visible]:[];
    }
  };
  const context={
    ws:{id:'a'},peer:{id:'b'},row:{scenario_evidence:{}},job:{timeout_s:10},
    signal,campaignSignal:campaign.signal,network,
    async save(){
      const actions=context.row.scenario_evidence.workspace?.switches;
      if (cancelBeforeReturn && actions?.length===2 && actions[1].route===routeA) task.abort(deadlineError);
    },
    client:{send:(method,params,options)=>send(method,params,options,false)},
    cleanupClient:{send:(method,params,options)=>send(method,params,options,true)},
    async readWorkspaceSessions(id, scope){
      assert.notEqual(scope,context.signal);
      scope.throwIfAborted();
      listReads.push(id);
      if(brokenLists && id==='b')throw Error('B list unavailable');
      if(id==='a' && holdRestoreList)await holdRestoreList;
      return {items:id==='a'?[{id:'ses_target'}]:[]};
    },
    async readEngine(path){
      assert.equal(path,endpoint);
      reads++;
      if(reads===1)throw Object.assign(Error('session is being registered'),{httpStatus:404});
      if(reads===2)return [{info:{role:'user',id:'unrelated'}}];
      if(reads===3)return [user];
      assert.equal(route,routeB);
      if(backgroundError)throw backgroundError;
      return [user,answer()];
    }
  };
  async function send(method,params,options,isCleanup) {
    const {expression}=params;
    const action=expression.includes("function clickWorkspaceEntry(");
    assert.equal(options.timeoutMs,isCleanup?1000:action?5000:2500);
    if (!isCleanup) assert.equal(options.signal,context.signal);
    options.signal.throwIfAborted();
    assert.equal(method,'Runtime.evaluate');
    if (isCleanup) {
      cleanupCalls.push({expression,signal:options.signal});
      if (cancelOnCleanupRead) campaign.abort(cancelled);
    }
    if (expression.includes('original_visible')) {
      peerProbes++;
      if (cancelOnPeer === 'task') task.abort(deadlineError);
      if (cancelOnPeer === 'campaign') campaign.abort(cancelled);
      options.signal.throwIfAborted();
      if (peerProbes<=peerTimeouts){
        if(leaveOnTimeout && peerProbes===peerTimeouts)route=foreignRoute;
        throw cdpTimeout(method,'peer read '+peerProbes);
      }
    }
    const readiness=expression.includes('function boundWorkspace(');
    if (readiness && readyTimeouts-- > 0) throw cdpTimeout(method,'route ready');
    const returning=route===routeB && action;
    const value=runInNewContext(expression,{location,document,localStorage,CSS:{escape:id=>id}});
    if (readiness && staleBinding && route===routeB && value===false) task.abort(deadlineError);
    if (returning && returnActionTimeout) throw cdpTimeout(method,'return receipt lost');
    return {result:{value}};
  }
  const t=turn();
  const switchRoute=()=>switchWhileRunning(context,t,'#/workspace/a/session');
  return {context,t,routes,listReads,cleanupCalls,deadlineError,cancelled,
    switchRoute,run:async()=>{const {listEvidence}=await switchRoute();await listEvidence;},
    get route(){return route;},get peerProbes(){return peerProbes;},get returnWrites(){return returnWrites;} };
}

test('INT-04 lets Coder retry startup beyond 30s inside the original turn deadline', async t => {
  const fixture=workspaceFixture();
  fixture.context.job.timeout_s=180;
  const initial=fixture.t.started_at;
  const original=fixture.context.readEngine;
  let shifted=false;
  t.mock.method(Date,'now',()=>initial+(shifted ? 34_000 : 0));
  fixture.context.readEngine=async (...args)=>{
    shifted=true;
    return original(...args);
  };
  await fixture.run();
  const evidence=fixture.context.row.scenario_evidence.workspace;
  assert.equal(evidence.accepted_at-initial,34_000);
  assert.equal(evidence.accept_deadline_at,initial+180_000);
  assert.deepEqual(fixture.routes,[routeB,routeA]);
});

test('INT-04 waits for the original message and both correlated lists while retrying a read-only timeout', async () => {
  const fixture=workspaceFixture({peerTimeouts:1});
  await fixture.run();
  assert.equal(fixture.peerProbes,2);
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.deepEqual(fixture.listReads,['b','a']);
  const evidence=fixture.context.row.scenario_evidence.workspace;
  assert.deepEqual(evidence.switches.map(action=>action.entrypoint),['sidebar-new-task','sidebar-session']);
  assert.deepEqual(evidence.switches.map(action=>action.operationId),[operationIds.b,operationIds.a]);
  assert.deepEqual(evidence.switches.map(action=>action.operation_id_source),['response_header','response_header']);
  assert.deepEqual(evidence.switches.map(action=>action.list_source),['workspace-service-readback','workspace-service-readback']);
  assert.equal((await workspaceGrade(fixture)).checks.find(x=>x.label==='后台与返回时助手回复一致').status,'passed');
});

test('INT-04 preserves business evidence and returns to A after repeated timeout reading B', async () => {
  const fixture=workspaceFixture({peerTimeouts:2});
  await fixture.run();
  assert.equal(fixture.peerProbes,2);
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.deepEqual(fixture.listReads,['b','a']);
  const evidence=fixture.context.row.scenario_evidence.workspace;
  assert.ok(evidence.switches[1].entered_at);
  assert.equal(evidence.background_assistant_id,'assistant_target');
  assert.equal(evidence.peer_view,undefined);
  assert.match(evidence.peer_view_error.message,/peer read 2/);
});

test('INT-04 leaves an unrelated route alone and preserves the original B failure', async () => {
  const fixture=workspaceFixture({peerTimeouts:2,leaveOnTimeout:true});
  await assert.rejects(fixture.run(),/侧栏入口不可用/);
  assert.deepEqual(fixture.routes,[routeB]);
  assert.equal(fixture.route,foreignRoute);
  const evidence=fixture.context.row.scenario_evidence.workspace;
  assert.match(evidence.peer_view_error.message,/peer read 2/);
  assert.ok(evidence.switches[1].navigation_rejected_at);
});

test('INT-04 also returns to A when the background engine check fails on B', async () => {
  const backgroundError=Error('engine read failed');
  const fixture=workspaceFixture({backgroundError});
  await assert.rejects(fixture.run(),error=>error===backgroundError);
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.equal(fixture.peerProbes,0);
});

test('INT-04 retries only observation when binding read times out', async () => {
  const fixture=workspaceFixture({readyTimeouts:1});
  await fixture.run();
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.deepEqual(fixture.listReads,['b','a']);
  assert.equal(fixture.returnWrites,1);
});

test('INT-04 returns to A once under an independent cleanup signal after the case deadline', async () => {
  const fixture=workspaceFixture({cancelOnPeer:'task'});
  await assert.rejects(fixture.run(),error=>error===fixture.deadlineError);
  assert.equal(fixture.context.signal.aborted,true);
  assert.equal(fixture.context.campaignSignal.aborted,false);
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.equal(fixture.returnWrites,1);
  assert.ok(fixture.cleanupCalls.every(call=>call.signal!==fixture.context.signal && !call.signal.aborted));
  assert.deepEqual(fixture.listReads,['b']);
});

test('INT-04 does not navigate after the campaign is stopped', async () => {
  const fixture=workspaceFixture({cancelOnPeer:'campaign'});
  await assert.rejects(fixture.run(),error=>error===fixture.cancelled);
  assert.deepEqual(fixture.routes,[routeB]);
  assert.equal(fixture.cleanupCalls.length,0);
  assert.equal(fixture.returnWrites,0);
});

test('INT-04 stops before cleanup navigation if the campaign ends during the route read', async () => {
  const fixture=workspaceFixture({cancelOnPeer:'task',cancelOnCleanupRead:true});
  await assert.rejects(fixture.run(),error=>error===fixture.deadlineError);
  assert.deepEqual(fixture.routes,[routeB]);
  assert.equal(fixture.cleanupCalls.length,1);
  assert.equal(fixture.returnWrites,0);
});

test('INT-04 confirms a return with read-only evidence after a lost click receipt', async () => {
  const fixture=workspaceFixture({returnActionTimeout:true});
  await fixture.run();
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.equal(fixture.returnWrites,1);
  assert.equal(fixture.cleanupCalls.length,0);
  const action=fixture.context.row.scenario_evidence.workspace.switches[1];
  assert.ok(action.entered_at);
  assert.match(action.navigation_reply_error.message,/return receipt lost/);
});

test('INT-04 can use cleanup if the case deadline expired before the return mutation was sent', async () => {
  const fixture=workspaceFixture({cancelBeforeReturn:true});
  await assert.rejects(fixture.run(),error=>error===fixture.deadlineError);
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.equal(fixture.returnWrites,1);
  const [,abortedPlan,recovery]=fixture.context.row.scenario_evidence.workspace.switches;
  assert.equal(abortedPlan.navigation_attempted_at,undefined);
  assert.ok(recovery.navigation_attempted_at);
  assert.deepEqual(fixture.listReads,['b']);
});

test('INT-04 preserves valid A/B evidence even when browser requests lack authoritative operation IDs', async () => {
  const fixture=workspaceFixture({browserReceipts:false});
  await fixture.run();
  const evidence=fixture.context.row.scenario_evidence.workspace;
  assert.deepEqual(evidence.switches.map(action=>action.request_id),['refresh-b','refresh-a']);
  assert.deepEqual(evidence.switches.map(action=>action.operationId),[undefined,undefined]);
  assert.deepEqual(evidence.switches.map(action=>action.listed_session_ids),[[],['ses_target']]);
  assert.equal(evidence.peer_view.matches,true);
  assert.equal(evidence.peer_view.original_visible,false);
  const grade=await workspaceGrade(fixture);
  assert.equal(grade.checks.find(x=>x.label==='后台与返回时助手回复一致').status,'passed');
  assert.ok(!grade.missing.some(label=>label.includes('工作区切换')));
});

test('INT-04 preserves independent evidence when a workspace list is unavailable', async () => {
  const fixture=workspaceFixture({brokenLists:true});
  await fixture.run();
  const evidence=fixture.context.row.scenario_evidence.workspace;
  assert.equal(evidence.switches[0].listed_session_ids,undefined);
  assert.match(evidence.switches[0].list_error.message,/B list unavailable/);
  assert.deepEqual(evidence.switches[1].listed_session_ids,['ses_target']);
  assert.equal(evidence.peer_view.matches,true);
  assert.equal(evidence.background_assistant_id,'assistant_target');
  const grade=await workspaceGrade(fixture);
  assert.equal(grade.checks.find(x=>x.label==='B 未展示 A，A 返回正确轮次').status,'unverified');
});

test('INT-04 returns to the original session before the sidebar list read completes', async () => {
  const list=Promise.withResolvers();
  const fixture=workspaceFixture({holdRestoreList:list.promise});
  const {listEvidence}=await fixture.switchRoute();
  try {
    assert.equal(fixture.route,routeA);
    assert.deepEqual(fixture.listReads,['b','a']);
    assert.equal(fixture.context.row.scenario_evidence.workspace.switches[1].listed_session_ids,undefined);
  } finally { list.resolve(); }
  await listEvidence;
  assert.deepEqual(fixture.context.row.scenario_evidence.workspace.switches[1].listed_session_ids,['ses_target']);
});

test('INT-04 does not accept a stale workspace binding even if the route shows B', async () => {
  const fixture=workspaceFixture({staleBinding:true});
  await assert.rejects(fixture.run(),error=>error===fixture.deadlineError||error.cause===fixture.deadlineError);
  const evidence=fixture.context.row.scenario_evidence.workspace;
  assert.equal(evidence.switches[0].entered_at,undefined);
  assert.equal(evidence.background_completed_at,undefined);
  assert.equal(evidence.peer_view,undefined);
  assert.deepEqual(fixture.routes,[routeB,routeA]);
});

test('INT-04 completes the round trip and grades contamination in B as a verification failure', async () => {
  const fixture=workspaceFixture({misplacedSession:true});
  await fixture.run();
  assert.deepEqual(fixture.routes,[routeB,routeA]);
  assert.equal(fixture.context.row.scenario_evidence.workspace.peer_view.original_visible,true);
  const result=await workspaceGrade(fixture);
  assert.equal(result.business,'failed');
  assert.equal(result.checks.find(x=>x.label==='B 未展示 A，A 返回正确轮次').status,'failed');
});

test('INT-04 reports unmet running condition when the target turn already finished', async () => {
  const context={ws:{id:'a'},peer:{id:'b'},row:{scenario_evidence:{}},job:{timeout_s:10},
    signal:new AbortController().signal,readEngine:async()=>[user,answer()]};
  await assert.rejects(switchWhileRunning(context,turn(),'#/workspace/a/session'),
    error=>error.blocked && /离开 A 前任务已结束/.test(error.message));
  assert.deepEqual(context.row.scenario_evidence.workspace.switches,[]);
});
