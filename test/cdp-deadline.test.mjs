import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {connectSocket,evaluate,evaluateReadOnly,isCdpUnavailable} from '../src/lib-cdp.mjs';
import {connectDev} from '../src/dev-client.mjs';
import {exerciseDesktopJob} from '../src/dev-turn.mjs';
import {runInNewContext} from 'node:vm';
import {rejectedDraft} from './fixture-rejected-draft.mjs';
import {runCampaign} from './fixture-campaign.mjs';

function useFixtureSocket(t,answer,connect=()=>true) {
  const original=globalThis.WebSocket;
  globalThis.WebSocket=class extends EventTarget {
    static OPEN=1;
    static CLOSING=2;
    readyState=0;

    constructor(url) {
      super();
      this.url=url;
      queueMicrotask(()=>{
        if(!connect(this)){
          this.dispatchEvent(new Event('error'));
          return;
        }
        this.readyState=1;
        this.dispatchEvent(new Event('open'));
      });
    }

    send(raw) {
      const {id,method,params}=JSON.parse(raw);
      const result=answer(method,params,this);
      if(result!==undefined)queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{
        data:JSON.stringify({id,result})
      })));
    }

    close() {
      this.readyState=3;
      this.dispatchEvent(new Event('close'));
    }
  };
  t.after(()=>{globalThis.WebSocket=original;});
}

function target(origin,id) {
  return {id,type:'page',url:origin,webSocketDebuggerUrl:origin.replace('http:','ws:')+'/devtools/page/'+id};
}

function fixtureProbe(origin,method,{expression}={}) {
  if(method!=='Runtime.evaluate')return {};
  let value;
  if(expression.includes('bridge:typeof'))value={bridge:true,origin};
  if(expression.includes('appBuildInfo'))value={devMode:true,version:'fixture'};
  if(expression.includes('state:document.readyState'))value={state:'complete',editor:true};
  if(expression.includes('registryEpoch:b.lease'))value={
    running:true,baseUrl:origin,token:'fixture',registryEpoch:'test:1',serverInstanceId:'fixture-server',
    identity:{accountId:'fixture-account',authSessionId:'fixture-login',identityGeneration:1},
  };
  assert.notEqual(value,undefined);
  return {result:{value}};
}

test('INT-05 timeout keeps the original failure, releases the QA page and allows FIL-01 to open its own draft',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-stalled-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const origin='http://127.0.0.1:39427';
  const items=[{id:'ws_fixture',path:path.join(root,'INT-05')},{id:'ws_next',path:path.join(root,'FIL-01')}];
  for(const item of items)await mkdir(item.path);
  t.mock.method(globalThis,'fetch',async url=>Response.json(new URL(url).pathname==='/json/list'?
    [target(origin,'healthy')]:{items}));
  const {turn,dom,actions}=rejectedDraft({prompt:'加载 qa-receipt 技能\n读取工单',delay:true});
  const state={baseUrl:origin,connected:true,tokenPresent:true,loading:true,selectedWorkspaceId:items[0].id,workspaces:items};
  Object.assign(dom,{window:{__openwork:{slice:()=>state},stop:()=>actions.push('stop-loads')},URL,performance:{timeOrigin:100}});
  dom.location.reload=()=>{
    actions.push('reload');
    dom.performance.timeOrigin++;
    state.loading=false;
  };
  dom.localStorage.getItem=()=>state.selectedWorkspaceId;
  const button={getClientRects:()=>[1],click(){
    actions.push('open-next');
    state.selectedWorkspaceId=items[1].id;
    dom.location.hash='#/workspace/ws_next/session';
  }};
  const query=dom.document.querySelector;
  Object.assign(dom.document,{readyState:'complete',
    querySelector:s=>s.includes('workspace-section-header')||s.includes('workspace-scroll')?{}:query(s),
    getElementById:id=>id===items[1].id?{closest:()=>({}),querySelectorAll:()=>[button]}:null,
  });
  useFixtureSocket(t,(method,params)=>{
    const expr=params.expression;
    if(method!=='Runtime.evaluate'||/bridge:typeof|appBuildInfo|state:document.readyState|registryEpoch:b.lease/.test(expr))
      return fixtureProbe(origin,method,params);
    if(expr.includes('info?.lease?.workspaces'))return {result:{value:true}};
    if(expr.includes('dedicatedWorkspace:own'))return {result:{value:{dedicatedWorkspace:true}}};
    return {result:{value:runInNewContext(expr,dom)}};
  });
  const desktop=await connectDev({cdpUrl:origin,connectTimeoutMs:1500,loginTimeoutMs:1000,runDir:root});
  t.after(()=>desktop.close());
  const options={signal:AbortSignal.timeout(6000),save:async()=>{}};
  const first={turns:[]},code='DESKTOP_WORKSPACE_MODEL_RUNTIME_STALLED';
  await assert.rejects(desktop.run({case_id:'INT-05',run_id:'fixture',workspace:items[0].path},first,{
    ...options,async exercise(){
      first.turns.push({...turn,status:'running'});
      throw Object.assign(Error('模型准备超时'),{code,blocked:true});
    }
  }),{code});
  assert.equal(first.turns[0].status,'blocked');
  assert.equal(first.draft_cleanup.status,'cleared');
  assert.equal(first.workspace_recovery.status,'recovered',JSON.stringify(first.diagnostic_errors));
  assert.equal(first.desktop_transition_guard,undefined);
  const second={turns:[]};
  await desktop.run({case_id:'FIL-01',run_id:'fixture',workspace:items[1].path},second,{
    ...options,async exercise(ctx){
      const ready=Error('next draft ready');
      await assert.rejects(exerciseDesktopJob({...ctx,onCheckpoint(stage){
        assert.equal(stage,'workspace-ready');
        throw ready;
      }}),error=>error===ready);
    }
  });
  assert.equal(second.renderer_workspace.ready,true);
  assert.equal(dom.location.hash,'#/workspace/ws_next/session');
  assert.deepEqual(actions,['back-to-edit','a','Delete','stop-loads','reload','open-next']);
});

test('one stale target does not mask a qualified window or suppress multiple-window detection',async t=>{
  const origin='http://127.0.0.1:39427';
  let ids=[],sockets=[];
  t.mock.method(globalThis,'fetch',async()=>Response.json(ids.map(id=>target(origin,id))));
  useFixtureSocket(t,(method,params)=>fixtureProbe(origin,method,params),socket=>{
    sockets.push(socket);
    return !socket.url.endsWith('/stale');
  });
  const config={cdpUrl:origin,connectTimeoutMs:1000,loginTimeoutMs:1000};
  for(ids of [['stale','healthy'],['healthy','stale']]){
    sockets=[];
    const client=await connectDev(config);
    try {
      assert.equal(client.targetInfo.targetId,'healthy');
      assert.equal(client.healthy,true);
      assert.deepEqual(sockets.map(socket=>socket.url.split('/').at(-1)),ids);
    } finally {client.close();}
    assert.ok(sockets.every(socket=>socket.readyState===3));
  }
  ids=['first','stale','second'];
  sockets=[];
  await assert.rejects(connectDev(config),/发现多个 MobileWork dev 主窗口/);
  assert.ok(sockets.every(socket=>socket.readyState===3));
});

test('attach cancellation closes pending sockets during capture, login and lease startup only',async t=>{
  const origin='http://127.0.0.1:39427';
  const config={cdpUrl:origin,connectTimeoutMs:1000,loginTimeoutMs:1000};
  t.mock.method(globalThis,'fetch',async()=>Response.json([target(origin,'healthy')]));
  let stall,waiting;
  useFixtureSocket(t,(method,params,socket)=>{
    if(stall && (method===stall || params.expression?.includes(stall))){
      waiting.resolve(socket);
      return;
    }
    return fixtureProbe(origin,method,params);
  });
  const {signal}=new AbortController();
  for (stall of ['Network.enable','state:document.readyState','registryEpoch:b.lease']) {
    const attach=new AbortController();
    const reason=Error('fixture case expired');
    waiting=Promise.withResolvers();
    const pending=assert.rejects(connectDev(config,{signal,attachSignal:attach.signal}),error=>error===reason);
    const socket=await waiting.promise;
    attach.abort(reason);
    await pending;
    assert.equal(socket.readyState,3);
    assert.equal(signal.aborted,false);
  }
  stall=null;
  const attach=new AbortController();
  const client=await connectDev(config,{signal,attachSignal:attach.signal});
  t.after(()=>client.close());
  attach.abort();
  assert.equal(client.healthy,true);
  assert.equal((await client.probeHealth()).state,'complete');
});

test('a read-only CDP probe retries a single timeout and respects case cancellation', async () => {
  const controller=new AbortController();
  const streamingTimeout=Object.assign(Error('observe timeout'),{code:'CDP_TIMEOUT'});
  let calls=0;
  const fake={async send(){
    if(++calls===1)throw streamingTimeout;
    return {result:{value:'ready'}};
  }};
  assert.equal(await evaluateReadOnly(fake,'document.readyState',{signal:controller.signal}),'ready');
  assert.equal(calls,2);
  const reason=Error('cancel the case');
  fake.send=async()=>{calls++;controller.abort(reason);throw streamingTimeout;};
  await assert.rejects(evaluateReadOnly(fake,'document.readyState',{signal:controller.signal}),error=>error===reason);
  assert.equal(calls,3);
});

test('Runtime.evaluate forwards the execution budget and caller signal to the socket',async()=>{
  const {signal}=new AbortController();
  const fake={async send(method,params,options){
    assert.equal(method,'Runtime.evaluate');
    assert.equal(params.timeout,39);
    assert.deepEqual(options,{timeoutMs:39,signal});
    return {result:{value:42}};
  }};
  assert.equal(await evaluate(fake,'42',{timeoutMs:39,signal}),42);
});

test('CDP request expiry has a transport type and leaves other commands usable',async t=>{
  useFixtureSocket(t,(method,params)=>params.expression==='stall'?undefined:{result:{value:method}});
  const {signal}=new AbortController();
  const client=await connectSocket('ws://127.0.0.1:9222/devtools/page/fixture',()=>{},signal);
  t.after(()=>client.close());
  assert.equal(client.healthy,true);
  await assert.rejects(evaluate(client,'stall',{timeoutMs:20}),error=>
    isCdpUnavailable(error)&&error.name==='TimeoutError'&&error.method==='Runtime.evaluate'&&error.code==='CDP_TIMEOUT');
  assert.equal(await evaluate(client,'healthy'),'Runtime.evaluate');
  assert.equal(client.healthy,true);
  client.close();
  assert.equal(client.healthy,false);
  await assert.rejects(evaluate(client,'healthy'),{code:'CDP_CONNECTION_LOST'});
});

test('desktop transport failures classify submission stage and skip further renderer commands',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mobilework-cdp-stage-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'workspace');
  await mkdir(workspace);

  let origin;
  const server=createServer((req,res)=>{
    const response=req.url==='/json/list'?[{
      id:'fixture',type:'page',url:origin,webSocketDebuggerUrl:origin.replace('http:','ws:')+'/devtools/page/fixture'
    }]:{items:[{id:'ws_test',path:workspace,workspaceType:'local'}]};
    res.end(JSON.stringify(response));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  origin='http://127.0.0.1:'+server.address().port;

  const calls=[];
  let personalDraftBusy=false;
  useFixtureSocket(t,(method,params)=>{
    if(method!=='Runtime.evaluate')return {};
    const {expression}=params;
    calls.push(expression);
    if(expression==='stall')return undefined;
    let value=false;
    if(expression.includes('bridge:typeof'))value={bridge:true,origin,vite:true};
    if(expression.includes('appBuildInfo'))value={devMode:true};
    if(expression.includes('state:document.readyState'))value={state:'complete',editor:true};
    if(expression.includes('registryEpoch:b.lease'))return fixtureProbe(origin,method,params);
    if(expression.includes('editor?.innerText.trim()'))value=personalDraftBusy;
    if(expression.includes('info?.lease?.workspaces'))value=true;
    if(expression.includes('dedicatedWorkspace:own'))return undefined;
    if(expression.includes('users.at(-1)?.dataset.messageId!==id'))value=true;
    return {result:{value}};
  });

  const client=await connectDev({cdpUrl:origin,connectTimeoutMs:2000,loginTimeoutMs:1000,runDir:root});
  t.after(()=>client.close());
  const job={case_id:'FIXTURE',run_id:'fixture-run',workspace};
  for(const submitted of [false,true]){
    const row={turns:[]};
    await assert.rejects(client.run(job,row,{
      signal:new AbortController().signal,save:async()=>{},
      async exercise({client:caseClient}){
        const turn={status:'running',started_at:Date.now()};
        if(submitted)Object.assign(turn,{submitted_at:Date.now(),sessionId:'ses_fixture',messageID:'msg_fixture',
          operationId:'op_fixture',submit_request_id:'request_fixture',submission_correlation:'http'});
        row.turns.push(turn);
        await evaluate(caseClient,'stall',{timeoutMs:20});
      }
    }),error=>error.code==='CDP_TIMEOUT'&&Boolean(error.blocked)===!submitted);
    assert.deepEqual(row.desktop_failure,{
      stage:submitted?'after-submit':'before-submit',code:'CDP_TIMEOUT',method:'Runtime.evaluate'
    });
    assert.equal(row.turns[0].status,submitted?'timeout':'blocked');
    assert.equal(row.turns[0].operationId,submitted?'op_fixture':undefined);
    assert.equal(row.turns[0].submit_request_id,submitted?'request_fixture':undefined);
    assert.equal(row.draft_cleanup.reason,'desktop-unavailable');
    assert.deepEqual(row.desktop_stages.map(({name,status})=>[name,status]),[
      ['personal-draft-check','completed'],['workspace-registration','completed'],['workspace-lease','completed'],
    ]);
    assert.equal(calls.at(-1),'stall');
  }
  assert.equal((await client.probeHealth()).state,'complete');
  const timedOutRow={turns:[]};
  await assert.rejects(client.run(job,timedOutRow,{
    signal:new AbortController().signal,save:async()=>{},
    async exercise(){
      timedOutRow.turns.push({status:'running',submitted_at:Date.now(),sessionId:'ses_fixture',messageID:'msg_fixture'});
      throw new DOMException('case deadline','TimeoutError');
    },
  }),{name:'TimeoutError'});
  assert.equal(timedOutRow.turns[0].stop_requested,true);
  assert.ok(timedOutRow.diagnostic_errors.some(error=>error.startsWith('renderer:')));

  personalDraftBusy=true;
  const busyRow={turns:[]};
  await assert.rejects(client.run(job,busyRow,{
    signal:new AbortController().signal,save:async()=>{},
    exercise:()=>assert.fail('a personal draft must stop the test before it starts'),
  }),{blocked:true});
  assert.equal(busyRow.workspaceId,undefined);
  assert.deepEqual(busyRow.desktop_stages.map(({name,status})=>[name,status]),[['personal-draft-check','blocked']]);
});

test('a reused desktop refreshes matching credentials and rejects changed or incomplete identity before registration',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mobilework-cdp-binding-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'workspace');
  await mkdir(workspace);
  const origin='http://127.0.0.1:39427';
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const route=new URL(url).pathname;
    if(route==='/json/list')return Response.json([target(origin,'healthy')]);
    requests.push([route,options.headers.Authorization,options.headers['X-MW-Registry-Epoch']]);
    assert.equal(route,'/workspaces');
    return Response.json({items:[{id:'ws_fixture',path:workspace,workspaceType:'local'}]});
  });
  let token='fixture',registryEpoch='test:1';
  let identity={accountId:'fixture-account',authSessionId:'fixture-login',identityGeneration:1};
  useFixtureSocket(t,(method,params)=>{
    if(method!=='Runtime.evaluate')return {};
    const {expression}=params;
    if(expression.includes('registryEpoch:b.lease'))return {result:{value:{
      running:true,baseUrl:origin,token,registryEpoch,serverInstanceId:'fixture-server',identity,
    }}};
    if(expression.includes('editor?.innerText.trim()'))return {result:{value:false}};
    if(expression.includes('info?.lease?.workspaces'))return {result:{value:true}};
    return fixtureProbe(origin,method,params);
  });
  const desktop=await connectDev({cdpUrl:origin,connectTimeoutMs:1000,loginTimeoutMs:1000,runDir:root});
  t.after(()=>desktop.close());
  const job={case_id:'FIXTURE',run_id:'fixture-run',workspace};
  const signal=new AbortController().signal;
  let exercises=0;
  const run=()=>desktop.run(job,{turns:[]},{signal,save:async()=>{},exercise:async()=>{exercises++;}});

  token='renewed';
  registryEpoch='test:2';
  await run();
  assert.deepEqual(requests,[['/workspaces','Bearer renewed','test:2']]);
  assert.equal(exercises,1);

  for(const changedIdentity of [{...identity,identityGeneration:2},{...identity,authSessionId:undefined}]){
    identity=changedIdentity;
    await assert.rejects(run(),{code:'DESKTOP_TARGET_CHANGED',blocked:true});
  }
  assert.equal(requests.length,1);
  assert.equal(exercises,1);
});

test('late CDP 204 survives case failure and exact readback releases the desktop',async t=>{
  for(const pendingProse of [false,true])await t.test(pendingProse?'final reply has no DOM prose':'original submit was unsettled',async t=>{
    const root=await mkdtemp(path.join(os.tmpdir(),'mobilework-cdp-settlement-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const workspace=path.join(root,'workspace');
    await mkdir(workspace);
    const origin='http://127.0.0.1:39427';
    const sessionId='ses_fixture',messageID='msg_original',operationId='op_'+'e'.repeat(64);
    const base='/workspace/ws_fixture/mobilecoder/session/'+sessionId;
    let terminalAt,rendererBound=false,socket;
    const routes=[];
    t.mock.method(globalThis,'fetch',async(url,options)=>{
      const route=new URL(url).pathname;
      if(route==='/json/list')return Response.json([target(origin,'healthy')]);
      routes.push(route);
      assert.equal(options.method,'GET');
      if(route==='/workspaces')return Response.json({items:[{id:'ws_fixture',path:workspace,workspaceType:'local'}]});
      assert.equal(route,base+'/message');
      return Response.json([{info:{id:messageID,role:'user',sessionID:sessionId}},
        {info:{id:'msg_reply',role:'assistant',parentID:messageID,sessionID:sessionId,
          ...(terminalAt?{finish:'stop',time:{completed:terminalAt}}:{finish:'tool-calls'})},
          parts:terminalAt?[{type:'text',text:'engine reply'}]:[]}]);
    });
    useFixtureSocket(t,(method,params,client)=>{
      socket=client;
      if(method==='Runtime.evaluate'){
        const {expression}=params;
        if(expression.includes('editor?.innerText.trim()'))return {result:{value:false}};
        if(expression.includes('info?.lease?.workspaces'))return {result:{value:true}};
        if(expression.includes('dedicatedWorkspace:own'))return {result:{value:null}};
        if(expression.includes('users.at(-1)?.dataset.messageId!==id'))return {result:{value:false}};
        if(expression.includes('function readLateDesktopReply'))return {result:{value:null}};
        if(expression.includes('users.at(-1)?.dataset.messageId===userId'))return {result:{value:rendererBound}};
      }
      return fixtureProbe(origin,method,params);
    });
    const event=(method,params)=>socket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({method,params})}));
    const desktop=await connectDev({cdpUrl:origin,connectTimeoutMs:1000,loginTimeoutMs:1000,runDir:root});
    t.after(()=>desktop.close());
    const job={case_id:'FIXTURE',run_id:'fixture-run',workspace,result_path:path.join(root,'result.json'),
      ...(pendingProse && {prompts:['fixture']})};
    const row={turns:[]},signal=new AbortController().signal,save=async()=>{};
    await assert.rejects(desktop.run(job,row,{signal,save,async exercise({network,registerSubmissionObserver}){
      const turn={index:1,status:'running',sessionId,messageID,started_at:Date.now(),submitted_at:Date.now(),
        desktop_submit_state:'attempted',...(pendingProse && {engine_terminal_observed_at:Date.now(),
          desktop_user_message_observed_at:Date.now(),visible_text:'partial renderer text',desktop_reply_readback:{status:'timeout'}})};
      row.turns.push(turn);
      event('Network.requestWillBeSent',{requestId:'original',wallTime:Date.now()/1000,timestamp:100,
        request:{method:'POST',url:origin+base+'/prompt_async',postData:JSON.stringify({messageID})}});
      registerSubmissionObserver(()=>{
        const request=network.find(item=>item.request_id==='original'&&item.messageID===messageID);
        turn.submission_http_status=request?.http_status;
        turn.operationId=request?.operationId;
      });
      throw new DOMException('case expired','TimeoutError');
    }}),{name:'TimeoutError'});
    if(pendingProse)row.status='timeout';
    event('Network.responseReceived',{requestId:'original',timestamp:150,response:{url:origin+base+'/prompt_async',
      status:204,headers:{'X-MW-Operation-Id':operationId}}});
    assert.equal(await desktop.reconcileTransition(job,row,{signal,save}),false);
    assert.equal(row.turns[0].operationId,operationId);
    terminalAt=Date.now();
    assert.equal(await desktop.reconcileTransition(job,row,{signal,save}),false);
    rendererBound=true;
    assert.equal(await desktop.reconcileTransition(job,row,{signal,save}),true);
    assert.equal(row.turns[0].status,pendingProse?'completed':'timeout');
    assert.equal(row.turns[0].desktop_settlement_readback.assistant_id,'msg_reply');
    assert.equal(routes.filter(route=>route===base+'/message').length,pendingProse?4:3);
    if(pendingProse){
      assert.equal(row.turns[0].text,'engine reply');
      assert.equal(row.turns[0].visible_text,undefined);
      assert.equal(row.turns[0].desktop_reply_readback.status,'timeout');
      assert.equal(row.flow_recovery.evidence.renderer_reply_confirmed,false);
      assert.equal(row.flow_recovery.original_turn.visible_text,'partial renderer text');
    }
  });
});

test('a lost pre-submit socket recovers only the same window during draft and lease reads',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mobilework-cdp-preflight-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'workspace');
  await mkdir(workspace);
  const requests=[];
  let origin;
  const server=createServer((req,res)=>{
    requests.push(req.url);
    res.end(JSON.stringify(req.url==='/json/list'?[{
      id:'fixture',type:'page',url:origin,webSocketDebuggerUrl:origin.replace('http:','ws:')+'/devtools/page/fixture',
    }]:{items:[{id:'ws_test',path:workspace,workspaceType:'local'}]}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  origin='http://127.0.0.1:'+server.address().port;

  const events=[];
  const draftReads=[];
  let scenario, staleSocket, replacementSocket;
  let identityGeneration=1;
  let registryEpoch='test:1';
  useFixtureSocket(t,(method,params,socket)=>{
    if(method!=='Runtime.evaluate')return {};
    const {expression}=params;
    let value=false;
    if(expression.includes('bridge:typeof'))value={bridge:true,origin};
    if(expression.includes('appBuildInfo'))value={devMode:true,version:'fixture'};
    if(expression.includes('state:document.readyState'))value={state:'complete',editor:true};
    if(expression.includes('registryEpoch:b.lease'))value={
      running:true,baseUrl:origin,token:'fixture',registryEpoch,
      serverInstanceId:'fixture-server',identity:{accountId:'a',authSessionId:'a1',identityGeneration},
    };
    if(expression.includes('editor?.innerText.trim()')){
      draftReads.push(socket);
      if(scenario==='lease')return {result:{value:false}};
      if(!staleSocket){
        staleSocket=socket;
        registryEpoch='test:2';
        if(scenario==='changed-account')identityGeneration++;
        if(scenario!=='ready')socket.close();
        return;
      }
      replacementSocket=socket;
      assert.notEqual(socket,staleSocket);
      assert.equal(socket.url,staleSocket.url);
      value=scenario==='busy';
    }
    if(expression.includes('info?.lease?.workspaces')){
      if(scenario==='lease'){
        if(!staleSocket){
          staleSocket=socket;
          socket.close();
          return;
        }
        replacementSocket=socket;
        assert.notEqual(socket,staleSocket);
        assert.equal(socket.url,staleSocket.url);
      }
      value=true;
    }
    return {result:{value}};
  });

  const client=await connectDev({cdpUrl:origin,connectTimeoutMs:2000,loginTimeoutMs:1000,runDir:root},
    {onEvent:(method,params)=>events.push([method,params])});
  t.after(()=>client.close());
  const job={case_id:'FIXTURE',run_id:'fixture-run',workspace};
  for(scenario of ['ready','lease','busy','changed-account']){
    staleSocket=null;
    replacementSocket=null;
    draftReads.length=0;
    requests.length=0;
    const row={turns:[]};
    const run=client.run(job,row,{
      signal:new AbortController().signal,save:async()=>{},
      async exercise({client:caseClient}){
        assert.ok(['ready','lease'].includes(scenario));
        const event=(socket,requestId)=>socket.dispatchEvent(new MessageEvent('message',{
          data:JSON.stringify({method:'Network.loadingFinished',params:{requestId}}),
        }));
        event(staleSocket,'obsolete');
        event(replacementSocket,'fresh');
        assert.equal(await evaluate(caseClient,'control'),false);
      },
    });
    if(['ready','lease'].includes(scenario)){
      await run;
      assert.deepEqual(requests,['/workspaces']);
      assert.ok(events.some(([name,params])=>name==='Network.loadingFinished'&&params.requestId==='fresh'));
      assert.ok(!events.some(([,params])=>params.requestId==='obsolete'));
    }else{
      await assert.rejects(run,scenario==='busy'?/当前个人会话/:{code:'DESKTOP_TARGET_CHANGED',blocked:true});
      assert.deepEqual(requests,[]);
      assert.equal(row.turns.length,0);
    }
    assert.equal(draftReads.length,['changed-account','lease'].includes(scenario)?1:2);
    assert.equal(row.desktop_recovery.initial_code,scenario==='ready'?'CDP_TIMEOUT':'CDP_CONNECTION_LOST');
    assert.equal(row.desktop_recovery.stage,scenario==='lease'?'workspace-lease':'personal-draft-check');
    assert.equal(row.desktop_recovery.status,scenario==='changed-account'?'failed':'recovered');
    assert.equal(client.healthy,scenario!=='changed-account');
    if(scenario==='changed-account')assert.match(row.desktop_recovery.error.message,/登录身份/);
  }
});

async function createCampaignFixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'mobilework-cdp-campaign-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const datasetRoot=path.join(root,'dataset');
  const caseIds=['SES-02','SES-01','FIL-01'];
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot,'catalog.jsonl'),caseIds.map(case_id=>JSON.stringify({
    case_id,group:'mobilework-basic-15',title:case_id,source:'mobilework-v1.1',driver:'conversation',
    input:{prompt:'只回收到。',files:[]},
  })).join('\n')+'\n');
  return {clientRoot:root,datasetRoot,outputDir:path.join(root,'evidence'),caseIds,
    logFiles:[],connectTimeoutMs:2000,loginTimeoutMs:1000};
}

test('a case deadline cancels attachment without caching a late connection or blocking later cases',async t=>{
  const config={...await createCampaignFixture(t),cdpUrl:'http://127.0.0.1:39428',caseTimeoutSeconds:1};
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  let caseDeadlines=0;
  t.mock.method(AbortSignal,'timeout',ms=>timeout(ms===1000&&++caseDeadlines===1?20:ms));
  const trace=[];
  let attempts=0;
  const result=await runCampaign(config,{log:()=>{},async connect(_,{signal,attachSignal}){
    const attempt=++attempts;
    trace.push('connect '+attempt);
    assert.notEqual(attachSignal,signal);
    if(attempt===1) {
      if(!attachSignal.aborted)await once(attachSignal,'abort');
      assert.equal(attachSignal.reason.name,'TimeoutError');
      assert.equal(signal.aborted,false);
    }
    return {connectionBinding:['target','origin','server','account','login',1],
      close:async()=>trace.push('close '+attempt),run:async job=>trace.push(job.case_id)};
  }});

  assert.deepEqual(trace,['connect 1','close 1','connect 2','SES-01','FIL-01','close 2']);
  assert.deepEqual(result.rows.map(row=>row.status),['timeout','completed','completed']);
  assert.equal(result.rows[0].error.type,'TimeoutError');
  assert.equal(result.state.error,undefined);
});

test('a failed lease recovery and a later socket close each drop the cached CDP connection',async t=>{
  const config=await createCampaignFixture(t);
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>timeout(ms===20000?500:ms));

  const workspaces=[];
  let origin;
  const server=createServer(async(req,res)=>{
    if(req.url==='/json/list'){
      res.end(JSON.stringify([{
        id:'fixture',type:'page',url:origin,webSocketDebuggerUrl:origin.replace('http:','ws:')+'/devtools/page/fixture',
      }]));
    }else if(req.method==='POST' && req.url==='/workspaces/local'){
      let body='';
      for await(const chunk of req)body+=chunk;
      const item={id:'ws_fixture_'+workspaces.length,path:JSON.parse(body).folderPath,workspaceType:'local'};
      workspaces.push(item);
      res.end(JSON.stringify(item));
    }else{
      res.end(JSON.stringify({items:workspaces}));
    }
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  origin='http://127.0.0.1:'+server.address().port;

  let failedLeaseSocket, recoverySocket, leasedSocket;
  useFixtureSocket(t,(method,{expression},socket)=>{
    if(method!=='Runtime.evaluate')return {};
    if(failedLeaseSocket && !recoverySocket && socket!==failedLeaseSocket)recoverySocket=socket;
    if(socket===recoverySocket)return;
    let value=false;
    if(expression.includes('bridge:typeof'))value={bridge:true,origin,vite:true};
    if(expression.includes('appBuildInfo'))value={devMode:true,version:'fixture'};
    if(expression.includes('state:document.readyState'))value={state:'complete',editor:true};
    if(expression.includes('registryEpoch:b.lease'))value={
      running:true,baseUrl:origin,token:'fixture',registryEpoch:'test:1',serverInstanceId:'server-fixture',
      identity:{accountId:'account',authSessionId:'login',identityGeneration:1},
    };
    if(expression.includes('info?.lease?.workspaces')){
      if(!failedLeaseSocket){
        failedLeaseSocket=socket;
        socket.close();
        return;
      }
      leasedSocket=socket;
      value=true;
    }
    return {result:{value}};
  });

  const connections=[], exercised=[];
  const result=await runCampaign({...config,cdpUrl:origin},{
    log:()=>{},
    async connect(config,options){
      const desktop=await connectDev(config,options);
      connections.push(desktop);
      const run=desktop.run;
      desktop.run=(job,row,scope)=>run(job,row,{
        ...scope,
        async exercise(){
          exercised.push(job.case_id);
          if(job.case_id==='SES-01')leasedSocket.close();
        },
      });
      return desktop;
    },
  });

  assert.equal(connections.length,3);
  assert.deepEqual(result.rows.map(row=>row.status),['blocked','completed','completed']);
  assert.equal(result.rows[0].error.code,'WORKSPACE_LEASE_TIMEOUT');
  assert.equal(result.rows[0].desktop_recovery.status,'failed');
  assert.equal(recoverySocket.readyState,3);
  assert.deepEqual(exercised,['SES-01','FIL-01']);
  assert.ok(connections.every(connection=>!connection.healthy));
});
