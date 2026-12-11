import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {clearFailedDraft,rendererWorkspaceReady,rendererWorkspaceReceipt,setDraftPermission,waitForRendererWorkspace} from '../src/dev-turn.mjs';
import {recordResultVerification} from '../src/dev-observation.mjs';
import {gradeCase} from '../src/grade.mjs';
import {maybeApprove,verifyApproval} from '../src/unified-approval.mjs';

const workspaceId='ws_fixture';
const draftRoute='#/workspace/ws_fixture/session';
const sessionId='ses_fixture';
const visible={getClientRects:()=>[{}],closest:()=>null};

function renderer(scope){
  return {async send(method,{expression}){
    assert.equal(method,'Runtime.evaluate');
    return {result:{value:runInNewContext(expression,scope)}};
  }};
}

function permissionFixture({initial='默认权限',existingDialog=false,hideTriggerInModal=false}={}){
  let mode=initial,expanded=false,dialog=existingDialog;
  const clicks=[];
  const trigger={...visible,get innerText(){return mode;},
    closest:()=>hideTriggerInModal && dialog ? {} : null,getAttribute(name){
    if(name==='aria-expanded')return String(expanded);
    if(name==='aria-controls' && expanded)return 'own-menu';
    return null;
  },click(){expanded=true;clicks.push('menu');}};
  const option=label=>({...visible,innerText:label,click(){
    expanded=false;
    clicks.push(label);
    if(label==='完全访问权限')dialog=true;
    else mode=label;
  }});
  const popup={...visible,getAttribute:()=> 'popover-content',
    querySelectorAll:()=>[option('默认权限'),option('完全访问权限')]};
  const confirm={...visible,innerText:'同意并开启',click(){
    dialog=false;
    mode='完全访问权限';
    clicks.push('confirm');
  }};
  const modal={...visible,querySelector:()=>({innerText:'确认开启完全访问权限'}),querySelectorAll:()=>[confirm]};
  const document={
    getElementById(id){assert.equal(id,'own-menu');return popup;},
    querySelectorAll(selector){
      if(selector.startsWith('[data-home-guide='))return [trigger];
      if(selector.startsWith('[role="dialog"]'))return dialog?[modal]:[];
      throw Error('Unscoped selector: '+selector);
    }
  };
  return {clicks,client:renderer({document,location:{hash:draftRoute}})};
}

test('selecting default permission leaves an unrelated full-access confirmation untouched',async()=>{
  const f=permissionFixture({initial:'完全访问权限',existingDialog:true});
  await setDraftPermission(f.client,'default',AbortSignal.timeout(3000),draftRoute);
  assert.deepEqual(f.clicks,['menu','默认权限']);
});

test('full access is confirmed once after the linked composer option opens its dialog',async()=>{
  const f=permissionFixture({hideTriggerInModal:true});
  await setDraftPermission(f.client,'full',AbortSignal.timeout(3000),draftRoute);
  assert.deepEqual(f.clicks,['menu','完全访问权限','confirm']);
});

test('full access leaves any pre-existing confirmation untouched',async()=>{
  const f=permissionFixture({existingDialog:true});
  await assert.rejects(setDraftPermission(f.client,'full',AbortSignal.timeout(3000),draftRoute),/其他弹窗已打开/);
  assert.deepEqual(f.clicks,[]);
});

function attachmentFixture({sameNode=true,editorText='',names=['report.xlsx'],deferRemoval=false}={}){
  const token='fixture-claim';
  const removed=[];
  let pending;
  const entries=names.map(name=>{
    const button={...visible,isConnected:true,click(){
      assert.equal(pending,undefined,'wait for the previous removal to render before clicking again');
      const remove=()=>{removed.push(name);this.isConnected=false;pending=undefined;};
      if(deferRemoval)pending=setImmediate(remove);
      else remove();
    }};
    const chip={...visible,textContent:name,parentElement:{parentElement:{querySelector:()=>button}}};
    return {button,chip};
  });
  const editor={...visible,innerText:editorText,querySelector:()=>null};
  const composer={matches:()=>true,querySelector:()=>editor,querySelectorAll:()=>entries.filter(({button})=>button.isConnected).map(({chip})=>chip)};
  const picker={closest:()=>composer};
  const document={querySelector:()=>picker,querySelectorAll:selector=>selector.includes('input[type="file"]')?[picker]:[]};
  const buttons=new WeakSet(entries.map(({button})=>sameNode?button:{}));
  const window={[Symbol.for('mobilework.eval.draft-attachment-claim')]:{token,buttons}};
  const client=renderer({document,window,location:{hash:draftRoute},localStorage:{getItem:()=>workspaceId}});
  const row={workspaceId,scenario_evidence:{
    draft_attachments:{route:draftRoute,workspaceId,token,names:[...names].sort()}}};
  return {client,row,removed};
}

test('cleans exact claimed QA attachment nodes even when failure precedes creation of a turn',async()=>{
  const f=attachmentFixture();
  const result=await clearFailedDraft(f.client,f.row,undefined,new Set([workspaceId]));
  assert.equal(result.status,'cleared');
  assert.deepEqual(f.removed,['report.xlsx']);
});

test('waits for the renderer to confirm each claimed QA attachment removal',async()=>{
  const names=['orders.csv','delivery.docx','work-order.txt'];
  const f=attachmentFixture({names,deferRemoval:true});
  const result=await clearFailedDraft(f.client,f.row,undefined,new Set([workspaceId]));
  assert.deepEqual(result,{status:'cleared',attachments:names});
  assert.deepEqual(f.removed,names);
});

test('does not clear a same-name replacement attachment or a draft containing new user text',async()=>{
  for(const f of [attachmentFixture({sameNode:false}),attachmentFixture({editorText:'user draft'})]){
    const result=await clearFailedDraft(f.client,f.row,undefined,new Set([workspaceId]));
    assert.equal(result.status,'preserved');
    assert.deepEqual(f.removed,[]);
  }
});

test('renderer readiness ignores stale requests and incomplete response bodies',()=>{
  const valid={workspaceId,method:'GET',path:'/workspace/ws_fixture/sessions',http_status:200};
  const stale={...valid,started_at:2,finished_at:20};
  const incomplete={...valid,started_at:10};
  const failed={...valid,started_at:10,finished_at:18,error:'net::ERR_ABORTED'};
  const fresh={...valid,started_at:10,finished_at:20,request_id:'fresh'};
  const navigation={networkIndex:1,startedAt:9};
  assert.equal(rendererWorkspaceReceipt([stale,{...stale},incomplete,failed],workspaceId,navigation),undefined);
  assert.equal(rendererWorkspaceReceipt([stale,incomplete,failed,fresh],workspaceId,navigation),fresh);
});

test('a fresh workspace receipt can settle readiness during a background shell refresh',()=>{
  const state={source:'inspector',sameRoute:true,sameOrigin:true,connected:true,tokenPresent:true,
    workspaceMatches:true,bound:true,routeError:false,loading:true,workspaceLoading:false};
  const receipt={request_id:'fresh'};
  assert.equal(rendererWorkspaceReady(state),false);
  assert.equal(rendererWorkspaceReady(state,receipt),true);
  assert.equal(rendererWorkspaceReady({...state,workspaceLoading:true},receipt),false);
  assert.equal(rendererWorkspaceReady({...state,workspaceMatches:false},receipt),false);
  assert.equal(rendererWorkspaceReady({...state,routeError:true},receipt),false);
  assert.equal(rendererWorkspaceReady({...state,sameRoute:false},receipt),false);
});

function readinessFixture(readState,probe,network=[]){
  const row={},controller=new AbortController();
  const state={source:'inspector',sameRoute:true,sameOrigin:true,connected:true,tokenPresent:true,
    workspaceMatches:true,bound:true,routeError:false,loading:true,workspaceLoading:false};
  let reads=0,probes=0;
  const client={async send(method,{expression}){
    assert.equal(method,'Runtime.evaluate');
    assert.match(expression,/function rendererWorkspaceState\(/);
    return {result:{value:readState({...state},++reads,controller)}};
  }};
  const context={client,row,signal:controller.signal,ws:{id:workspaceId,path:path.resolve('workspace-fixture')},
    network,workspaceServiceOrigin:'http://127.0.0.1:9000',
    probeWorkspaceEngine(signal){probes++;return probe(signal);}};
  return {row,get probes(){return probes;},run:()=>waitForRendererWorkspace(context,draftRoute,{networkIndex:0,startedAt:9})};
}

test('the exact workspace engine can be reached while the desktop session list is still pending',async()=>{
  const list={workspaceId,method:'GET',path:'/workspace/ws_fixture/sessions',started_at:10,request_id:'pending-list'};
  const fixtures=[false,true].map(workspaceLoading=>readinessFixture(state=>({...state,workspaceLoading}),
    signal=>{assert.equal(signal.aborted,false);return {healthy:true};},[list]));
  await Promise.all(fixtures.map(fixture=>fixture.run()));
  for(const fixture of fixtures){
    assert.equal(fixture.probes,1);
    assert.equal(fixture.row.renderer_workspace.readySource,'scoped-engine-health');
    assert.deepEqual(fixture.row.renderer_workspace.engineProbe,{status:'healthy'});
    assert.deepEqual(fixture.row.renderer_workspace.sessionList,{request_id:'pending-list',http_status:null,finished_at:null});
    assert.equal(fixture.row.renderer_workspace.refreshRequested,false);
  }
});

test('a delayed original list remains valid if the engine probe fails',async()=>{
  const list={workspaceId,method:'GET',path:'/workspace/ws_fixture/sessions',started_at:10,request_id:'original-list'};
  const fixture=readinessFixture((state,reads)=>{
    if(reads===2)Object.assign(list,{http_status:200,finished_at:25});
    return state;
  },()=>{throw Object.assign(Error('engine unavailable'),{httpStatus:503});},[list]);
  await fixture.run();
  assert.equal(fixture.probes,1);
  assert.equal(fixture.row.renderer_workspace.readySource,'browser-session-list');
  assert.equal(fixture.row.renderer_workspace.request_id,'original-list');
  assert.equal(fixture.row.renderer_workspace.engineProbe.http_status,503);
});

test('an in-flight session list is not refreshed or discarded at the refresh threshold',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10});
  const list={workspaceId,method:'GET',path:'/workspace/ws_fixture/sessions',started_at:10,request_id:'original-list'};
  const fixture=readinessFixture((state,reads)=>{
    if(reads===2)t.mock.timers.setTime(12011);
    if(reads===3)Object.assign(list,{http_status:200,finished_at:12012});
    return {source:'network',sameRoute:state.sameRoute};
  },()=>({healthy:true}),[list]);
  await fixture.run();
  assert.equal(fixture.probes,0);
  assert.equal(fixture.row.renderer_workspace.refreshRequested,false);
  assert.equal(fixture.row.renderer_workspace.request_id,'original-list');
});

test('engine health does not authorize a different or unconfirmed renderer scope',async()=>{
  const stop=Error('stop test');
  const changedStates=[{bound:false},{sameOrigin:false},{connected:false},{tokenPresent:false},
    {workspaceMatches:false},{routeError:true},{source:'network'}];
  await Promise.all(changedStates.map(async changed=>{
    const fixture=readinessFixture((state,reads,controller)=>{
      if(reads===3)controller.abort(stop);
      return reads===1?state:{...state,...changed};
    },()=>({healthy:true}));
    await assert.rejects(fixture.run(),error=>error===stop);
    assert.equal(fixture.probes,1);
    assert.equal(fixture.row.renderer_workspace.ready,undefined);
  }));
  const moved=readinessFixture((state,reads)=>({...state,sameRoute:reads===1}),()=>({healthy:true}));
  await assert.rejects(moved.run(),{code:'DESKTOP_DRAFT_ROUTE_CHANGED'});
});

test('an unconfirmed engine reply cannot open the gate while the list is pending',async()=>{
  const stop=Error('stop test');
  for(const value of [{healthy:false},null]){
    const fixture=readinessFixture((state,reads,controller)=>{
      if(reads===3)controller.abort(stop);
      return state;
    },()=>value);
    await assert.rejects(fixture.run(),error=>error===stop);
    assert.equal(fixture.probes,1);
    assert.equal(fixture.row.renderer_workspace.ready,undefined);
    assert.deepEqual(fixture.row.renderer_workspace.engineProbe,{status:'unhealthy'});
  }
});

async function approvalFixture(t,cards,{toolName='task',foreignDirectory=false}={}){
  const fixture=path.resolve('attachment-fixture','approval-only.txt');
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-approval-fixture-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'workspace');
  const childDirectory=path.join(foreignDirectory?root:workspace,'session-folder');
  await mkdir(workspace);
  await mkdir(childDirectory);
  const directory=await realpath(childDirectory);
  const target='per_intended';
  const clicked=[];
  const selection=cards.map(id=>{
    const card={...visible,getAttribute:()=>id??null};
    const button={...visible,closest:selector=>selector==='[data-permission-request-id]'?card:null,
      innerText:'允许一次',click:()=>clicked.push(id)};
    card.querySelectorAll=selector=>selector==='button'?[button]:[];
    return card;
  });
  const document={querySelectorAll:()=>selection.filter(card=>card.getAttribute())};
  const job={scenario_id:'permission',workspace,approval_file:fixture};
  const request={id:target,sessionID:'ses_child',permission:'read',patterns:[fixture],
    tool:{messageID:'msg_child',callID:'call_read'}};
  const turn={messageID:'msg_parent',text:'PERM-7653'};
  const row={turns:[turn],scenario_evidence:{}};
  const messages=[{info:{id:'msg_assistant',sessionID:sessionId,parentID:turn.messageID},parts:[
    {type:'tool',tool:toolName,callID:'call_parent',state:{metadata:{sessionId:request.sessionID}}}]}];
  const child=[{info:{id:'msg_child',sessionID:request.sessionID},parts:[{id:'part_read',type:'tool',tool:'read',callID:'call_read',
    state:{status:'completed',input:{filePath:fixture},output:'PERM-7653'}}]}];
  const routes=[];
  const context={job,row,ws:{id:workspaceId,path:workspace},network:[],save:async()=>{},signal:new AbortController().signal,
    client:renderer({document,location:{hash:draftRoute+'/'+sessionId}}),async readEngine(route){
      routes.push(route);
      const url=new URL(route,'http://127.0.0.1');
      if(url.pathname==='/permission')return url.searchParams.get('directory')===directory?[request]:[];
      if(url.pathname.endsWith('/children'))return [{id:request.sessionID,parentID:sessionId,directory}];
      assert.equal(url.pathname,'/session/'+request.sessionID+'/message');
      assert.equal(url.searchParams.get('directory'),directory);
      return child;
    }};
  return {context,clicked,routes,directory,run:()=>maybeApprove(context,sessionId,turn,messages)};
}

test('approval looks up the owned child instance and only clicks the exact active request ID',async t=>{
  const f=await approvalFixture(t,['per_unrelated','per_intended'],{toolName:'subagent'});
  await f.run();
  assert.deepEqual(f.clicked,['per_intended']);
  assert.equal(f.context.row.scenario_evidence.approval.ui_request_id,'per_intended');
  assert.equal(f.context.row.scenario_evidence.approval.child_directory,f.directory);
  assert.ok(!f.routes.includes('/permission'));
});

test('approval never queries an instance outside the owned workspace',async t=>{
  const f=await approvalFixture(t,['per_intended'],{foreignDirectory:true});
  await f.run();
  assert.deepEqual(f.clicked,[]);
  assert.deepEqual(f.routes,['/session/'+sessionId+'/children']);
});

test('a temporary pending-list read timeout leaves the original approval available for the next observation',async t=>{
  const f=await approvalFixture(t,['per_intended']);
  const get=f.context.readEngine;
  let first=true;
  f.context.readEngine=async route=>{
    if(first&&route.startsWith('/permission?')){
      first=false;
      throw Object.assign(Error('pending list timed out'),{code:'WORKSPACE_REQUEST_TIMEOUT'});
    }
    return get(route);
  };
  await f.run();
  assert.deepEqual(f.clicked,[]);
  await f.run();
  assert.deepEqual(f.clicked,['per_intended']);
});

test('approval does not click again when the original CDP response is lost',async t=>{
  const f=await approvalFixture(t,['per_intended']);
  const execute=f.context.client.send;
  f.context.client.send=async (...args)=>{
    await execute(...args);
    throw Object.assign(Error('click result timed out'),{code:'CDP_TIMEOUT'});
  };
  await f.run();
  await f.run();
  assert.deepEqual(f.clicked,['per_intended']);
  assert.equal(f.context.row.scenario_evidence.approval_attempt.status,'unconfirmed');
  assert.equal(f.context.row.scenario_evidence.approval,undefined);
});

test('legacy or ambiguous approval cards leave the pending request unanswered',async t=>{
  for(const ids of [[undefined],['per_unrelated'],['per_intended','per_intended']]){
    const f=await approvalFixture(t,ids);
    await f.run();
    const evidence=f.context.row.scenario_evidence;
    assert.equal(evidence.approval,undefined);
    assert.ok(evidence.approval_ui.status);
    evidence.pending_approval.observed_at-=16000;
    await f.run();
    assert.deepEqual(f.clicked,[]);
  }
});

test('approval receipt verification selects the unique successful reply in the same workspace',async t=>{
  const f=await approvalFixture(t,['per_intended']);
  await f.run();
  const approval=f.context.row.scenario_evidence.approval;
  const request={method:'POST',workspaceId,path:'/workspace/ws_fixture/mobilecoder/permission/per_intended/reply',
    permission_reply:'once',started_at:approval.clicked_at+2};
  f.context.network.push({...request,workspaceId:'ws_other',http_status:200,request_id:'foreign'},
    {...request,http_status:404,request_id:'not-found'},{...request,http_status:200,request_id:'success'});
  await verifyApproval(f.context);
  assert.equal(approval.http_reply.request_id,'success');
});

test('approval receipt verification leaves multiple matching successes unresolved',async t=>{
  const f=await approvalFixture(t,['per_intended']);
  await f.run();
  const approval=f.context.row.scenario_evidence.approval;
  const request={method:'POST',workspaceId,path:'/workspace/ws_fixture/mobilecoder/permission/per_intended/reply',
    permission_reply:'once',started_at:approval.clicked_at+2,http_status:200};
  f.context.network.push({...request,request_id:'one'},{...request,request_id:'two'});
  await assert.rejects(verifyApproval(f.context),/缺少本次匹配审批 ID 和选项的成功 HTTP 回执/);
  assert.equal(approval.http_reply,null);
  assert.deepEqual(approval.http_attempts.map(attempt=>attempt.request_id),['one','two']);
});

test('a completed refusal scenario keeps its flow result when approval verification fails',async()=>{
  const job={case_id:'INT-03',run_id:'example',prompts:['拒绝审批'],inputs:[]};
  const turn={status:'completed',desktop_submit_state:'settled',sessionId,messageID:'msg_test',visible_text:'PERM-7653',tools:[]};
  const row={case_id:job.case_id,run_id:job.run_id,status:'completed',workspaceId,scenario_evidence:{},turns:[turn]};
  await recordResultVerification(row,'审批响应与原子调用核验',()=>verifyApproval({row}));
  const result=await gradeCase(job,row);
  assert.equal(row.status,'completed');
  assert.equal(turn.desktop_submit_state,'settled');
  assert.equal(result.business,'failed');
  assert.equal(result.checks.find(item=>item.label==='审批响应与原子调用核验').status,'unverified');
  assert.ok(result.missing.includes('审批申请、子调用和应答 HTTP 回执'));
  assert.ok(!result.missing.includes('本题完成终态'));
});
