import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import {runCampaign} from './fixture-campaign.mjs';
import {createNetworkObserver,desktopTransitionGuard,observeEngine,reconcileCapturedPromptReceipts} from '../src/dev-observation.mjs';
import {canAttachDesktop,followupReadRecoveryRoute,serverApi} from '../src/dev-client.mjs';
import {canObserveAway} from '../src/dev-turn.mjs';

test('passive route recovery needs the exact 204 and both user observations, even without an operation ID',()=>{
  const turn={sessionId:'ses_a',messageID:'msg_a',submitted_at:10,submit_request_id:'req',
    desktop_user_message_observed_at:20,engine_user_message_observed_at:22,submission_correlation:'http+dom'};
  const req={request_id:'req',workspaceId:'ws_a',sessionId:'ses_a',messageID:'msg_a',started_at:12,response_at:19,
    method:'POST',http_status:204,path:'/workspace/ws_a/mobilecoder/session/ses_a/prompt_async'};
  assert.equal(canObserveAway(turn,'ws_a',[req]),true);
  for(const change of [{submission_correlation:'ambiguous-http'},{desktop_user_message_observed_at:null},
    {engine_user_message_observed_at:null},{stop_requested:true},{later_session_turn_pending:true},{abortReceipt:{}}])
    assert.equal(canObserveAway({...turn,...change},'ws_a',[req]),false);
  for(const change of [{workspaceId:'ws_b'},{sessionId:'ses_b'},{messageID:'msg_b'},{request_id:'other'},
    {response_at:11},{http_status:202}])
    assert.equal(canObserveAway(turn,'ws_a',[{...req,...change}]),false);
  assert.equal(canObserveAway(turn,'ws_a',[req,{...req,request_id:'other'}]),false);
});

const binary=process.env.MOBILEWORK_EVAL_TEST_ELECTRON;
test('the editor alone cannot qualify a desktop still connecting to the workspace service', () => {
  const status={editor:true,login:false};
  assert.equal(canAttachDesktop({...status,workspaceService:'waiting'}),false);
  assert.equal(canAttachDesktop({...status,workspaceService:'ready'}),true);
  assert.equal(canAttachDesktop({...status,workspaceService:'unobserved'}),true);
  assert.equal(canAttachDesktop({...status,login:true,workspaceService:'ready'}),false);
});

test('serverApi supports both mobileworkServerInfo and legacy openworkServerInfo IPC names', async () => {
  const payload={running:true,baseUrl:'http://127.0.0.1:43210',ownerToken:'tok',hostToken:'ht',
    lease:{registryEpoch:'ep:1'},serverInstanceId:'srv-1',identity:{accountId:'a',authSessionId:'s',identityGeneration:1}};
  for (const supported of ['mobileworkServerInfo','openworkServerInfo']) {
    const called=[];
    const client={async send(method,params){
      assert.equal(method,'Runtime.evaluate');
      const value=await runInNewContext(params.expression,{
        window:{__MOBILEWORK_ELECTRON__:{async invokeDesktop(name){
          called.push(name);
          if(name===supported) return payload;
          throw {type:'mobilework-ipc-error-v1',code:'MW109000001',causeCode:'mobilework:desktop',
            diagnosticMessage:'Electron desktop bridge method is not implemented yet: '+name};
        }}},
      });
      return {result:{value}};
    }};
    const api=await serverApi(client,new AbortController().signal,2000);
    assert.equal(api.origin,'http://127.0.0.1:43210');
    assert.deepEqual(called, supported==='mobileworkServerInfo'
      ? ['mobileworkServerInfo']
      : ['mobileworkServerInfo','openworkServerInfo']);
  }
});

test('serverApi falls back only for the named missing IPC method and redacts failures',async()=>{
  for(const [error,expected] of [
    [{diagnosticMessage:'store backend not implemented'},'store backend'],
    [{message:'Electron desktop bridge method is not implemented yet: otherMethod'},'otherMethod'],
    [{code:'MW1',causeCode:'execution_identity_stale',ownerToken:'DEMO_OWNER'},'execution_identity_stale'],
    [{diagnosticMessage:'oops ownerToken=DEMO_OWNER clientToken: DEMO_CLIENT'},'oops'],
    [{ownerToken:'DEMO_OWNER',clientToken:'DEMO_CLIENT'},'IPC error'],
  ]) {
    const calls=[];
    const client={send:async(_,p)=>({result:{value:await runInNewContext(p.expression,{
      window:{__MOBILEWORK_ELECTRON__:{async invokeDesktop(name){calls.push(name);throw error;}}},
    })}})};
    await assert.rejects(serverApi(client,new AbortController().signal,1000),
      e=>e.message.includes(expected)&&!e.message.includes('DEMO_'));
    assert.deepEqual(calls,['mobileworkServerInfo']);
  }
});

test('续问缺少受理回执时，只允许重新读取上一已结算轮的会话',()=>{
  const previous={index:1,sessionId:'ses_qa',desktop_submit_state:'settled'};
  const followup={index:2,submitted_at:42,desktop_submit_state:'attempted'};
  const row={workspaceId:'ws_qa',turns:[previous,followup]};
  assert.equal(followupReadRecoveryRoute(row),'#/workspace/ws_qa/session/ses_qa');
  assert.equal(followupReadRecoveryRoute({...row,turns:[followup]}),null);
  assert.equal(followupReadRecoveryRoute({...row,turns:[previous,{...followup,sessionId:'ses_other'}]}),null);
  assert.equal(followupReadRecoveryRoute({...row,turns:[{...previous,desktop_submit_state:'attempted'},followup]}),null);
});

test('a cold runtime can publish its lease after the editor loads', async t => {
  const endpoint=createServer((req,res)=>{
    assert.equal(req.headers['x-mw-registry-epoch'],'fixture:1');
    res.end(JSON.stringify({items:[]}));
  });
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  t.after(()=>endpoint.close());
  const origin='http://127.0.0.1:'+endpoint.address().port;
  let reads=0, startupSignal;
  const client={async send(_method,_params,{signal}){
    startupSignal=signal;
    const value=++reads===1 ? {running:false} : {running:true,baseUrl:origin,token:'fixture',registryEpoch:'fixture:1'};
    return {result:{value}};
  }};
  const api=await serverApi(client,new AbortController().signal,650);
  assert.equal(reads,2);
  // A completed startup budget must not cancel subsequent business requests.
  if(!startupSignal.aborted)await once(startupSignal,'abort');
  assert.deepEqual(await api.request('GET','/workspaces'),{items:[]});
});

test('lease polling reports its own timeout and preserves caller cancellation', async () => {
  const client={async send(){return {result:{value:{running:false}}};}};
  const controller=new AbortController();
  await assert.rejects(serverApi(client,controller.signal,20),e=>e.blocked && /租约超时/.test(e.message));
  const pending=serverApi(client,controller.signal,5000);
  const reason=new Error('user cancelled');
  controller.abort(reason);
  await assert.rejects(pending,e=>e===reason);
});

test('an opt-in Node submit preserves the authoritative 204 response receipt', async t => {
  const operationId='op_'+'b'.repeat(64);
  const server=createServer((req,res)=>{
    assert.equal(req.method,'POST');
    if(req.url==='/rejected'){
      res.writeHead(409,{'content-type':'application/json','x-mw-operation-id':operationId});
      res.end('{}');
      return;
    }
    if(req.url==='/session/ses_test/prompt_async')res.writeHead(204,{'X-MobileWork-Run-Recovery':'paused-active-run'});
    else if(req.url==='/legacy')res.writeHead(204,{'X-MW-Operation-Id':'client-placeholder'});
    else res.writeHead(204,{'X-MW-Operation-Id':operationId});
    res.end();
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const client={async send(){return {result:{value:{
    running:true,baseUrl:'http://127.0.0.1:'+server.address().port,token:'fixture',registryEpoch:'fixture:1',
  }}};}};
  const api=await serverApi(client,new AbortController().signal,1000);
  assert.equal(await api.request('POST','/submit',{}),null);
  assert.deepEqual(await api.requestPromptReceipt('/submit',{}),{
    status:204,operationId,operation_id_source:'response_header',
  });
  assert.deepEqual(await api.requestPromptReceipt('/legacy',{}),{
    status:204,operationId:null,operation_id_source:null,
  });
  assert.deepEqual(await api.requestPromptReceipt('/session/ses_test/prompt_async',{}),{
    status:204,operationId:null,operation_id_source:null,operation_header:{direct:'absent'},run_recovery:'paused-active-run',
  });
  await assert.rejects(api.requestPromptReceipt('/rejected',{}),error=>error.httpStatus===409);
});

test('CDP attaches a response operation ID only to a scoped 204 prompt POST', () => {
  const operationId='op_'+'a'.repeat(64);
  const origin='http://127.0.0.1:8000';
  const route='/workspace/ws_test/mobilecoder/session/ses_one/prompt_async';
  const url=origin+route;
  const rows=[];
  const observer=createNetworkObserver(()=>{});
  observer.scope(origin,['ws_test'],rows);
  const request=(id,{method='POST',target=url,headers={},redirectResponse}={})=>
    observer.observe('Network.requestWillBeSent',{requestId:id,wallTime:1,timestamp:10,redirectResponse,
      request:{method,url:target,headers,postData:'{"messageID":"msg_one","model":{"providerID":"fixture","modelID":"chat","unused":"excluded"}}'}});
  const reply=(id,{target=url,status=204,value=operationId}={})=>
    observer.observe('Network.responseReceived',{requestId:id,timestamp:10.125,response:{status,url:target,
      headers:{'X-Mw-Operation-ID':value}}});
  request('valid',{headers:{'X-MW-Operation-Id':'old'}});
  reply('valid');
  request('preflight',{method:'OPTIONS'});
  reply('preflight');
  request('rejected');
  reply('rejected',{status:409});
  request('legacy',{headers:{'x-mw-operation-id':'old'}});
  reply('legacy',{value:'malformed'});
  request('redirected');
  request('redirected',{target:'http://127.0.0.1:8001'+route,redirectResponse:{status:307}});
  reply('redirected',{target:'http://127.0.0.1:8001'+route});

  const receipt=rows[0];
  assert.equal(receipt.operationId,operationId);
  assert.equal(receipt.operation_id_source,'response_header');
  assert.equal(receipt.http_status,204);
  assert.equal(receipt.response_at,1125);
  assert.equal(receipt.sessionId,'ses_one');
  assert.equal(receipt.messageID,'msg_one');
  assert.deepEqual(receipt.requestedModel,{providerID:'fixture',modelID:'chat'});
  assert.equal(rows[1].operationId,null);
  assert.equal(rows[2].operationId,null);
  assert.equal(rows[3].operationId,'old');
  assert.equal(rows[3].operation_id_source,'request_header');
  assert.equal(rows[4].operationId,null);
  assert.equal(rows[4].http_status,undefined);
});

test('desktop transition waits for a settled submission and first-send route', () => {
  const turn = {index:1, submitted_at:100, desktop_submit_state:'attempted', status:'timeout'};
  const pending = reason => ({status:'unresolved',reason,turnIndex:1});
  assert.equal(desktopTransitionGuard([{status:'blocked'}]),null);
  assert.deepEqual(desktopTransitionGuard([turn]),pending('SUBMISSION_RECEIPT_UNCONFIRMED'));
  const accepted={...turn,submission_http_status:204,stop_requested:true};
  assert.deepEqual(desktopTransitionGuard([accepted]),pending('ENGINE_TERMINAL_UNCONFIRMED'));
  const terminal={...accepted,engine_terminal_observed_at:200};
  assert.deepEqual(desktopTransitionGuard([terminal]),pending('DESKTOP_ROUTE_UNCONFIRMED'));
  assert.equal(desktopTransitionGuard([{...terminal,desktop_user_message_observed_at:190}]),null);
  assert.deepEqual(desktopTransitionGuard([{...terminal,status:'completed',submission_correlation:'ambiguous-http'}]),pending('SUBMISSION_AMBIGUOUS'));
  assert.equal(desktopTransitionGuard([{...turn,desktop_submit_state:'not-submitted'}]),null);
  const direct={...accepted,submit_channel:'desktop-loopback-engine',abortReceipt:{acknowledged:true}};
  assert.deepEqual(desktopTransitionGuard([direct]),pending('ENGINE_TERMINAL_UNCONFIRMED'));
  assert.equal(desktopTransitionGuard([{...direct,engine_user_message_verified_at:190,engine_terminal_verified_at:200}]),null);
  const navigation={workspaceId:'ws_one',peerWorkspaceId:'ws_two',scenario_evidence:{workspace:{
    sessionId:'ses_one',parent_message_id:'msg_one',switches:[{target_id:'ws_two',navigation_attempted_at:180,entered_at:190}]}},
  };
  assert.deepEqual(desktopTransitionGuard([],navigation),{status:'unresolved',reason:'DESKTOP_NAVIGATION_UNCONFIRMED'});
  navigation.scenario_evidence.workspace.switches.push({target_id:'ws_one',navigation_attempted_at:210,entered_at:215});
  assert.equal(desktopTransitionGuard([],navigation),null);
});

test('approval receipts use the response header of the successful exact workspace request',()=>{
  const observer=createNetworkObserver(()=>{});
  const origin='http://127.0.0.1:8000', rows=[];
  const base=origin+'/workspace/ws_test/mobilecoder/permission/per_one/reply';
  const operationId='op_'+'b'.repeat(64);
  observer.scope(origin,['ws_test'],rows);
  for (const [requestId,target,status] of [
    ['success',base,200],['directory-mismatch',base+'?directory=other',200],
    ['rejected',base,409],['wrong-workspace',base.replace('ws_test','ws_foreign'),200],
  ]) {
    observer.observe('Network.requestWillBeSent',{requestId,wallTime:1,timestamp:10,
      request:{method:'POST',url:base,headers:{},postData:'{"reply":"once"}'}});
    observer.observe('Network.responseReceived',{requestId,timestamp:10.125,
      response:{url:target,status,headers:{'X-MW-Operation-Id':operationId}}});
  }
  assert.equal(rows[0].operationId,operationId);
  assert.equal(rows[0].operation_id_source,'response_header');
  assert.equal(rows[0].permission_reply,'once');
  assert.ok(rows.slice(1).every(row=>row.operationId===null));
});

test('a receipt arriving during a later case is backfilled only to the original case',()=>{
  const observer=createNetworkObserver(()=>{});
  const origin='http://127.0.0.1:8000';
  const first={workspaceId:'ws_old',workspace_network:[],turns:[
    {index:1,sessionId:'ses_old',messageID:'msg_old',submitted_at:950,ended_at:1100,status:'completed'},
  ]};
  const next={workspaceId:'ws_new',workspace_network:[],turns:[]};
  const url=origin+'/workspace/ws_old/mobilecoder/session/ses_old/prompt_async';
  observer.scope(origin,[first.workspaceId],first.workspace_network);
  observer.observe('Network.requestWillBeSent',{requestId:'old',wallTime:1,timestamp:10,
    request:{method:'POST',url,postData:'{"messageID":"msg_old"}'}});
  observer.reset();
  observer.scope(origin,[next.workspaceId],next.workspace_network);
  const operationId='op_'+'f'.repeat(64);
  observer.observe('Network.responseReceived',{requestId:'old',timestamp:10.5,
    response:{url,status:204,headers:{'X-MW-Operation-Id':operationId}}});
  assert.equal(reconcileCapturedPromptReceipts(next),0);
  assert.equal(next.workspace_network.length,0);
  assert.equal(reconcileCapturedPromptReceipts(first),1);
  assert.equal(first.turns[0].operationId,operationId);
  assert.equal(first.turns[0].submission_late_receipt_at,1500);
  assert.equal(reconcileCapturedPromptReceipts(first),0);
});

test('a dev deadline survives garbage collection and still respects parent cancellation', async () => {
  const moduleUrl = new URL('../src/dev-client.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import {setTimeout as sleep} from 'node:timers/promises';
    import {deadline} from ${JSON.stringify(moduleUrl)};
    const parent = new AbortController();
    const cancelled = deadline(30000, parent.signal);
    parent.abort(new Error('cancelled'));
    assert.equal(cancelled.reason, parent.signal.reason);

    const pending = deadline(500, new AbortController().signal);
    const end = Date.now() + 2000;
    do {
      await sleep(20);
      globalThis.gc();
    } while (!pending.aborted && Date.now() < end);
    assert.equal(pending.reason?.name, 'TimeoutError');
  `;
  await promisify(execFile)(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {timeout:10000});
});

test('an in-flight engine error and long tool result survive in the scoped redacted receipt',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'dev-eval-engine-receipt-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const turn={index:1,sessionId:'ses_fixture',messageID:'usr_one'};
  const full='x'.repeat(34000)+'_final_marker';
  const messages=[
    {info:{role:'assistant',id:'unrelated',parentID:'another_user'},parts:[{type:'text',text:'unrelated turn contents'}]},
    {info:{role:'assistant',id:'asst_one',parentID:'usr_one',error:{name:'mock-error'}},
      parts:[{type:'reasoning',text:'reasoning to omit'},{type:'tool',tool:'example',callID:'call_one',state:{
        status:'error',input:{authorization:'test-secret'},output:full,error:'controlled failure'}}]}
  ];
  let saved=0;
  await observeEngine(messages,turn,async()=>{saved++;},dir);
  await observeEngine(messages,turn,async()=>{saved++;},dir);
  assert.equal(saved,1);assert.equal(turn.tools[0].error,'controlled failure');assert.equal(turn.engine_error.name,'mock-error');
  assert.equal(turn.tools[0].output_truncated,true);
  const receipt=await readFile(path.join(dir,turn.engine_receipt),'utf8');
  assert.match(receipt,/_final_marker/);assert.doesNotMatch(receipt,/unrelated turn contents|reasoning to omit|test-secret/);
});
// This runs inside the hidden renderer. Single-choice pages advance immediately
// and only the final choice sends the complete set of answers to the engine.
async function showQuestionFixture(session) {
  const base=session.slice(0,session.indexOf('/session/'));
  const {directory}=await (await fetch(session)).json();
  const query='?'+new URLSearchParams({directory});
  const [request]=await (await fetch(base+'/question'+query)).json();
  const panel=document.createElement('div');
  panel.className='border-[var(--mw-question-panel-border)]';
  // Like the desktop composer, the question stays in view below a long transcript.
  panel.style.cssText='position:fixed;bottom:0;left:0;background:white;z-index:10';
  document.body.appendChild(panel);
  const answers=[];
  for(const [index,page] of request.questions.entries()){
    panel.innerHTML='<div><div><span></span></div><div><button aria-label="上一题">‹</button>'+
      '<span></span><button aria-label="下一题">›</button><button aria-label="关闭">×</button></div></div>'+
      '<div><button aria-label="停止本次任务">停止</button></div>';
    const [header,body]=panel.children;
    header.querySelector('span').textContent=page.question;
    const [prev,next]=header.querySelectorAll('button');
    prev.disabled=index===0;
    next.disabled=index===request.questions.length-1;
    prev.nextElementSibling.textContent=(index+1)+'/'+request.questions.length;
    const answer=await new Promise(resolve=>{
      const stop=body.querySelector('button[aria-label="停止本次任务"]');
      stop.onclick=async()=>{
        const response=await fetch(session+'/abort'+query,{method:'POST'});
        if(!response.ok)throw Error('Question abort rejected');
        panel.remove();
        resolve(null);
      };
      for(const [i,option] of page.options.entries()){
        const button=document.createElement('button');
        button.innerHTML='<span></span><span></span>';
        button.firstElementChild.textContent=String(i+1);
        button.lastElementChild.textContent=option.label;
        button.onclick=()=>resolve(option.label);
        body.insertBefore(button,body.lastElementChild);
      }
    });
    if(answer===null)return false;
    answers.push([answer]);
  }
  const reply=await fetch(base+'/question/'+request.id+'/reply'+query,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({answers})});
  if(!reply.ok)throw Error('Question reply rejected');
  panel.remove();
  return true;
}

const fixtureHtml = `<!doctype html><meta charset=utf-8><title>MobileWork test fixture</title>
<div data-testid="workspace-section-header">Synthetic workspace</div>
<div data-testid="workspace-scroll"><div id="ws_test"><div data-workspace-row-header><div data-workspace-actions>
<button type="button" id="new-task" data-slot="tooltip-trigger">New task</button>
<button aria-haspopup="menu" data-slot="tooltip-trigger">Workspace menu</button>
</div></div></div></div>
<div contenteditable="true" data-lexical-editor="true" id="prompt" style="white-space:pre-wrap"></div>
<div data-home-guide="composer"><button aria-label="权限">完全访问权限</button><button aria-label="运行任务">Send</button></div>
<div data-session-messages="true" id="messages"></div>
<div data-session-messages="true" aria-hidden="true" id="hidden-messages"></div>
<script>
${showQuestionFixture}
const editor=document.querySelector('#prompt');let index=0;
editor.addEventListener('beforeinput',event=>{
 // Preserve embedded newlines in a text node, as Lexical's controlled text insertion does.
 if(event.inputType==='insertText' && event.data?.includes('\\n')){
   event.preventDefault();
   editor.append(document.createTextNode(event.data));
 }
});
document.querySelector('#new-task').onclick=()=>{
 localStorage.setItem('openwork.react.newTaskDraftWorkspace','ws_test');
 localStorage.setItem('openwork.react.activeWorkspace','ws_test');
 location.hash='#/workspace/ws_test/session';
 void fetch('/workspace/ws_test/sessions');
};
window.__MOBILEWORK_ELECTRON__={invokeDesktop:async name=> name==='appBuildInfo'
  ? {version:'fixture',openworkDevMode:true}
  : {running:true,baseUrl:location.origin,ownerToken:'fixture-local',serverInstanceId:'fixture-server',
     identity:{accountId:'fixture-account',authSessionId:'fixture-login',identityGeneration:1},
     lease:{registryEpoch:'test:1',workspaces:[{id:'ws_test'}]}}};
document.querySelector('[aria-label=运行任务]').onclick=async()=>{
 const prompt=editor.innerText.trim(), n=++index, sid='ses_fixture';
 const root='#/workspace/ws_test/session';
 if(!location.hash.startsWith(root)||localStorage.getItem('openwork.react.newTaskDraftWorkspace')!=='ws_test')throw Error('Wrong draft target');
 const msg=document.createElement('div');msg.dataset.messageRole='user';msg.dataset.messageId='msg_'+n;
 msg.innerText=prompt;
 const wrong=msg.cloneNode(true);wrong.dataset.messageId='msg_unrelated_'+n;messages.appendChild(wrong);
 // Keep a same-text distractor without making it the active user turn.
 messages.appendChild(msg);editor.innerText='';
 document.querySelector('#hidden-messages').appendChild(msg.cloneNode(true));
 location.hash=root+'/'+sid;
 const session='/workspace/ws_test/mobilecoder/session/'+sid;
 const progress=document.createElement('div');
 progress.setAttribute('role','status');
 progress.innerHTML='<div role="progressbar" aria-valuetext="第 1 步，共 5 步"></div>';
 document.body.appendChild(progress);
 if(window.simulateFirstSend&&n===1)await window.simulateFirstSend();
 const response=await fetch(session+'/prompt_async',{
   method:'POST',body:JSON.stringify({messageID:'msg_'+n,prompt,model:{providerID:'fixture',modelID:document.querySelector('#models')?.title??'chat'}})});
 if(response.status!==204)throw Error('Prompt not accepted');
 progress.remove();
 if(window.routeAway && n===2){
   setTimeout(()=>{location.hash='#/workspace/ws_other/session/ses_other';},900);
   setTimeout(()=>{location.hash=root+'/'+sid;},5200);
 }
 const readHistory=async()=>await (await fetch(session+'/message')).json();
 if(window.deferQuestion && n===2){
   while(!await (await fetch('/fixture-settling')).json())await new Promise(r=>setTimeout(r,100));
 }
 let history=await readHistory();
 if(history.some(m=>m.info.parentID==='msg_'+n && m.parts.some(p=>p.callID==='call_late'))){
   while(!await (await fetch('/fixture-settling')).json())await new Promise(r=>setTimeout(r,100));
   const card=document.createElement('div');
   card.dataset.permissionRequestId='per_late';
   card.innerHTML='<span>fixture.txt</span><button>允许一次</button>';
   const send=()=>fetch('/workspace/ws_test/mobilecoder/permission/per_late/reply',{
     method:'POST',body:JSON.stringify({reply:'once'})});
   const failed=await send();
   if(failed.status!==503)throw Error('Expected failed automatic reply');
   document.body.appendChild(card);
   await new Promise(resolve=>card.querySelector('button').onclick=async()=>{
     if((await send()).ok){card.remove();resolve();}
   });
   history=await readHistory();
 }
 if(history.some(entry=>entry.info.parentID==='msg_'+n && entry.parts.some(p=>p.tool==='question' && p.state.status==='running'))){
   if(!await showQuestionFixture(session))return;
   history=await readHistory();
 }
 const answer=history.findLast(entry=>entry.info.parentID==='msg_'+n);
 const view=document.createElement('div');view.dataset.messageRole='assistant';view.dataset.messageId='asst_'+n;
 const text=document.createElement('div');text.className='markdown-content prose';text.innerText=answer.parts.find(p=>p.type==='text').text;
 view.appendChild(text);messages.appendChild(view);
};
</script>`;

for(const [scenario,title] of [
  ['plain','existing hidden Electron target: register a test workspace, send two UI turns, join tool/network/visible evidence and detach'],
  ['no-id','hidden Electron target: two headerless submissions preserve delivery and business but lack strict operation evidence'],
  ['first','hidden Electron target: answer two question pages in one POST, settle and continue the same session'],
  ['manual','hidden Electron target: independent question timeout stops only the owned turn and confirms cleanup'],
  ['late','hidden Electron target: approval after timeout uses one bound click, then confirms the original reply'],
  ['late-question','hidden Electron target: a question first exposed after case timeout gets one reply in settlement'],
  ['route-return','hidden Electron target: a temporary route change after 204 does not end the original case or trigger a resend'],
])test(title, {
  skip: !binary && 'Set MOBILEWORK_EVAL_TEST_ELECTRON to an installed Electron executable',timeout:40000
}, async t=>{
  const lateQuestion=scenario==='late-question';
  const late=scenario==='late'||lateQuestion;
  const withQuestions=scenario==='first'||scenario==='manual'||lateQuestion;
  let settling=false;
  const root=await mkdtemp(path.join(os.tmpdir(),'mobilework-dev-eval-test-'));
  const sessions=[],workspaces=[],calls=[];
  const questions=[
    {header:'格式',question:'请选择文件格式',options:[{label:'表格',description:'分列显示'},{label:'文本',description:'逐行显示'}]},
    {header:'排序',question:'请选择排序方式',options:[{label:'升序',description:'小到大'},{label:'降序',description:'大到小'}]}
  ];
  const request={id:'que_fixture',sessionID:'ses_fixture',tool:{messageID:'asst_question',callID:'call_question'},questions};
  const replies=[],aborts=[];
  let pending;
  let quit=false;
  const api=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'), route=url.pathname;
    if(route==='/fixture-lifecycle'){res.end(quit?'quit':'alive');return;}
    const body=[];for await(const x of req)body.push(x);
    const data=body.length?JSON.parse(Buffer.concat(body)):null;
    res.setHeader('Content-Type','application/json');
    if(route==='/'){
      res.setHeader('Content-Type','text/html;charset=utf-8');
      const controls=scenario==='plain'?`<style>
        [data-workspace-row-header]{height:36px}
        [data-workspace-row-header]:not(:hover) [data-workspace-actions]{display:none}
        </style><button id="models" title="自动" aria-expanded="false" aria-controls="choices">自动</button>
        <div id="choices" role="listbox" hidden><button data-slot="command-item">fixture</button></div>
        <script>
          const menu=document.querySelector('#models'), choicesEl=document.querySelector('#choices');
          menu.onclick=()=>{choicesEl.hidden=!choicesEl.hidden;menu.setAttribute('aria-expanded',String(!choicesEl.hidden))};
          choicesEl.querySelector('button').onclick=()=>{menu.title=menu.innerText='fixture';menu.click()};
        </script>`:'';
      res.end(fixtureHtml+controls+(scenario==='plain'?'<script type="module" src="/assets/app-fixture.js"></script>':'')+
        (scenario==='route-return'?'<script>window.routeAway=true</script>':'')+
        (lateQuestion?'<script>window.deferQuestion=true</script>':''));
      return;
    }
    if(route==='/assets/app-fixture.js'){
      res.setHeader('Content-Type','text/javascript');
      res.end(`window.simulateFirstSend=async()=>{
        const c={onPhase(){}},s=async()=>{},b=()=>{},j=()=>{},z=()=>{},f=()=>{};
        c.onPhase("preparing-workspace");
        c.onPhase("creating-session");
        c.onPhase("initializing-session");
        c.onPhase("sending-message");
        try{f({firstSend:!0,a:1})}finally{await s(),b()}
        j(p=>p&&{...p,phase:"finalizing-session"}),z(null),f()
      }`);
      return;
    }
    if(route==='/workspaces'){assert.equal(req.headers.authorization,'Bearer fixture-local');res.end(JSON.stringify({items:workspaces,registryEpoch:'test:2'}));return;}
    if(route==='/workspaces/local'){
      workspaces.push({id:'ws_test',path:data.folderPath,workspaceType:'local'});res.end('{}');return;
    }
    if(route==='/workspace/ws_test/sessions'){res.end('[]');return;}
    if(late && route==='/fixture-settling'){res.end(JSON.stringify(settling));return;}
    if(late && route==='/workspace/ws_test/mobilecoder/permission'){
      res.end(JSON.stringify(pending?[{id:'per_late',sessionID:'ses_fixture',permission:'read',patterns:['fixture.txt'],
        tool:{callID:'call_late',messageID:'asst_2'}}]:[]));return;
    }
    if(late && route==='/workspace/ws_test/mobilecoder/permission/per_late/reply'){
      replies.push(data);
      if(replies.length===1){res.writeHead(503);res.end('{}');return;}
      if(!pending){res.writeHead(409);res.end('{}');return;}
      Object.assign(pending.step,pending.answer);
      pending.step.info.time.completed=Date.now();
      pending=null;
      res.end('true');return;
    }
    if((withQuestions||late) && route==='/workspace/ws_test/mobilecoder/session/ses_fixture' && req.method==='GET'){
      res.end(JSON.stringify({id:request.sessionID,directory:workspaces[0].path}));return;
    }
    if(withQuestions && route==='/workspace/ws_test/mobilecoder/session/ses_fixture/abort' && req.method==='POST'){
      aborts.push(req.headers.origin);
      if(!pending || aborts.length!==1){res.writeHead(409);res.end('false');return;}
      const {step}=pending;
      // The stop click alone is not evidence of engine termination or a dismissed panel.
      await new Promise(resolve=>setTimeout(resolve,200));
      const completed=Date.now(), state=step.parts[0].state;
      state.status='error';
      state.error='Question aborted';
      state.time.end=completed;
      step.info.error={name:'MessageAbortedError',data:{message:'Message aborted'}};
      step.info.time.completed=completed;
      pending=null;
      res.end('true');return;
    }
    if(withQuestions && route.startsWith('/workspace/ws_test/mobilecoder/question')){
      if(url.searchParams.get('directory')!==workspaces[0].path){res.writeHead(400);res.end('{}');return;}
      if(route.endsWith('/question') && req.method==='GET'){
        res.end(JSON.stringify(pending?[request]:[]));return;
      }
      if(route.endsWith('/question/que_fixture/reply') && req.method==='POST'){
        replies.push(data);
        if(!pending){res.writeHead(409);res.end('{}');return;}
        const {step,answer}=pending;
        const completed=Date.now(), state=step.parts[0].state;
        state.status='completed';
        state.output=JSON.stringify(data.answers);
        state.time.end=completed;
        step.info.finish='tool-calls';
        step.info.time.completed=completed;
        answer.info.time.completed=completed;
        sessions.push(answer);
        pending=null;
        res.end('true');return;
      }
    }
    if(route.endsWith('/prompt_async')){
      calls.push(data);
      const n=calls.length, text=n===1?'收到':'BOX-281';
      if(n===2)await new Promise(resolve=>setTimeout(resolve,700));
      sessions.push({info:{role:'user',id:data.messageID,sessionID:'ses_fixture'},parts:[{type:'text',text:data.prompt}]});
      const answer={info:{role:'assistant',id:'asst_'+n,parentID:data.messageID,sessionID:'ses_fixture',finish:'stop',modelID:'fixture',
          tokens:{input:10,output:3},time:{completed:Date.now()}},
        parts:[{type:'tool',tool:'read',id:'part_'+n,callID:'call_'+n,state:{status:'completed',input:{filePath:'fixture.txt'},output:'scoped fixture output'}},
          {type:'reasoning',text:'excluded-private-part'},{type:'text',text}]};
      if(scenario==='route-return' && n===2){
        const step={info:{role:'assistant',id:'asst_2',parentID:data.messageID,sessionID:'ses_fixture',time:{created:Date.now()}},
          parts:[{type:'text',text}]};
        sessions.push(step);
        setTimeout(()=>{Object.assign(step,answer);step.info.time.completed=Date.now();},2000);
      }else if(scenario==='late' && n===2){
        const step={info:{role:'assistant',id:'asst_2',parentID:data.messageID,sessionID:'ses_fixture',time:{created:Date.now()}},
          parts:[{type:'tool',tool:'read',callID:'call_late',state:{status:'running',input:{filePath:'fixture.txt'}}}]};
        pending={step,answer};
        sessions.push(step);
      }else if(withQuestions && n===(lateQuestion?2:1)){
        const start=Date.now();
        const step={info:{role:'assistant',id:request.tool.messageID,sessionID:request.sessionID,parentID:data.messageID,
          modelID:'fixture',time:{created:start}},parts:[{type:'tool',id:'part_question',callID:request.tool.callID,tool:'question',
          state:{status:'running',input:{questions},time:{start}}}]};
        pending={step,answer};
        sessions.push(step);
      }else sessions.push(answer);
      res.writeHead(204,scenario==='no-id'?{}:{'X-MW-Operation-Id':'op_'+String(n).repeat(64)});res.end();return;
    }
    if(route.endsWith('/message')){
      const visible=lateQuestion && !settling ? sessions.filter(m=>m!==pending?.step) : sessions;
      res.end(JSON.stringify(visible));return;
    }
    res.writeHead(404);res.end('{}');
  });
  api.listen(0,'127.0.0.1');await once(api,'listening');
  const portProbe=createServer().listen(0,'127.0.0.1');await once(portProbe,'listening');
  const debugPort=portProbe.address().port;await new Promise(done=>portProbe.close(done));
  const origin='http://127.0.0.1:'+api.address().port;
  const fixturePath=path.join(root,'fixture.cjs');
  await writeFile(fixturePath, "const {app,BrowserWindow}=require('electron'); let win;app.whenReady().then(()=>{win=new BrowserWindow({show:false});win.loadURL("+JSON.stringify(origin)+");setInterval(async()=>{try{if(await (await fetch("+JSON.stringify(origin+'/fixture-lifecycle')+")).text()==='quit')app.quit();}catch{app.quit();}},300);setTimeout(()=>app.quit(),35000);});");
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const proc=spawn(binary,['--remote-debugging-port='+debugPort,'--user-data-dir='+path.join(root,'profile'),fixturePath],{env,windowsHide:true,stdio:['pipe','ignore',process.env.MW_FIXTURE_DEBUG?'inherit':'ignore']});
  const exited=once(proc,'exit');if(process.env.MW_FIXTURE_DEBUG)exited.then(r=>console.log('fixture exit',r));
  t.after(async()=>{
    quit=true;
    if(proc.exitCode===null){const timeout=setTimeout(()=>proc.kill(),3000);try{await exited;}finally{clearTimeout(timeout);}}
    api.closeAllConnections();await new Promise(done=>api.close(done));if(!process.env.MW_FIXTURE_DEBUG)await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  });
  const source=path.join(root,'dataset');await mkdir(source);
  const c={case_id:'SES-02',title:'Synthetic two-turn fixture',source:'mobilework-v1.1',group:'mobilework-basic-15',driver:'conversation',
    asset_root:'mobilework/',input:{files:[],prompt:'读取编号：\n第一行\n\n再读两行\n第四行\n测试柜编号是什么？只回编号。'},expected:{oracle:{answer:'BOX-281'}}};
  await writeFile(path.join(source,'catalog.jsonl'),JSON.stringify(c)+'\n');
  const keep=scenario==='plain' && process.env.MW_DEV_EVAL_KEEP_DEMO==='1';
  const outputDir=keep?fileURLToPath(new URL('../runs/demo-synthetic-electron',import.meta.url)):path.join(root,'out');
  const config={cdpUrl:'http://127.0.0.1:'+debugPort,connectTimeoutMs:10000,loginTimeoutMs:3000,
    clientRoot:root,outputDir,datasetRoot:source,caseIds:['SES-02'],logFiles:[]};
  if(scenario==='plain')config.desktopModel='fixture';
  if(scenario==='manual')Object.assign(config,{questionTimeoutSeconds:1,questionMode:'manual'});
  if(late)Object.assign(config,{caseTimeoutSeconds:9,approvalAssist:true,perf:true,perfIntervalMs:500});
  const logs=[];
  const result=await runCampaign(config,{signal:AbortSignal.timeout(late?29000:19000),lateRecoveryPollMs:400,lateRecoveryTimeoutMs:12000,
    log:text=>{logs.push(text);if(late && text.includes('正在核对原请求'))settling=true;if(process.env.MW_FIXTURE_DEBUG)console.log(text);}});
  const row=JSON.parse(await readFile(path.join(result.dir,'cases/SES-02/result.json'),'utf8'));
  if(scenario==='plain'){
    assert.deepEqual(row.turns.map(t=>t.model_control?.changed),[true,false]);
    assert.ok(row.turns.every(t=>t.transcript_timing?.assistant_id===t.assistant_message_id && t.transcript_timing?.dom_at>=t.submitted_at));
    const saved=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
    assert.deepEqual(saved.desktopDiagnostics.turns.map(t=>t.model.status),['matched','matched']);
    assert.equal(row.first_send?.status,'observed',JSON.stringify(row.first_send_probe));
    assert.equal(row.first_send.metrics.messageID,'msg_1');
    assert.equal(row.first_send.metrics.steps.length,1);
    assert.equal(result.state.diagnostics.groups[0].observed,1);
    assert.equal(result.state.diagnostics.groups[0].phases,1,JSON.stringify(row.first_send_probe));
  }
  if(scenario==='manual'){
    assert.equal(row.status,'timeout',JSON.stringify({logs,error:row.error}));
    assert.equal(row.error?.code,'QUESTION_INPUT_TIMEOUT');
    assert.equal(calls.length,1);
    assert.deepEqual(row.turns.map(turn=>turn.messageID),['msg_1']);
    const [first]=row.turns;
    assert.equal(first.question_timeout?.source,'question');
    assert.equal(first.question_timeout?.seconds,1);
    assert.equal(first.question_cleanup?.status,'confirmed',JSON.stringify(first.question_cleanup));
    const report=await readFile(path.join(result.dir,'报告.md'),'utf8');
    assert.match(report,/追问超时 1 秒.*原轮已中止并清卡/);
    assert.equal(row.desktop_transition_guard,undefined);
    assert.deepEqual(replies,[]);
    assert.deepEqual(aborts,[origin]);
    assert.equal(pending,null);
    assert.equal(sessions.at(-1).info.error?.name,'MessageAbortedError');
    assert.ok(sessions.at(-1).info.time.completed);
    return;
  }
  assert.deepEqual(aborts,[]);
  assert.equal(row.status,'completed',JSON.stringify({logs,reason:row.reason,target:result.state.target,
    ...(lateQuestion?{guard:row.desktop_transition_guard,questions:row.turns.at(-1)?.question_events,replies}: {})}));
  assert.equal(row.renderer_workspace.ready,true);
  assert.equal(result.state.target.build.version,'fixture');
  assert.equal(calls.length,2);
  if(lateQuestion){
    assert.equal(row.flow_recovery.original_case.status,'timeout');
    const turn=row.turns[1];
    assert.equal(turn.desktop_reply_readback.late_confirmed,true);
    assert.equal(turn.visible_text,'BOX-281');
    assert.equal(turn.question_events.length,1);
    assert.equal(turn.question_events[0].observed_in_settlement,true);
    assert.equal(turn.question_events[0].first_option.status,'confirmed');
    assert.equal(turn.pending_question,undefined);
    assert.deepEqual(replies,[{answers:[['表格'],['升序']]}]);
    assert.equal(pending,null);
    return;
  }
  if(late){
    assert.equal(row.flow_recovery.original_case.status,'timeout');
    assert.equal(row.turns[1].desktop_reply_readback.late_confirmed,true);
    assert.deepEqual(replies,[{reply:'once'},{reply:'once'}]);
    assert.equal(row.turns[1].approval_assists.length,1);
    assert.equal(row.turns[1].approval_assists[0].phase,'late-settlement');
    assert.equal(row.turns[1].late_approvals[0].auto_failed,true);
    const run=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
    assert.equal(run.counts.strictPassed,0);
    assert.equal(run.counts.businessPassed,1);
    assert.ok(run.performance.stageAlignment['SES-02'].lateSettlement.sampleCount>0);
    assert.ok(run.performance.cases['SES-02'].lateSettlement.sampleCount>0);
  }
  if(withQuestions){
    assert.deepEqual(replies,[{answers:[['表格'],['升序']]}]);
    assert.equal(pending,null);
    const [first,second]=row.turns;
    assert.equal(first.question_events.length,1);
    const [event]=first.question_events;
    assert.equal(event.questionId,request.id);
    assert.equal(event.status,'completed');
    assert.deepEqual(event.first_option.selected,[1,1]);
    assert.equal(event.first_option.status,'confirmed');
    assert.equal(first.pending_question,undefined);
    assert.equal(first.tools.find(tool=>tool.callId===request.tool.callID)?.status,'completed');
    assert.equal(first.visible_text,'收到');
    assert.equal(second.question_events?.length??0,0);
  }
  assert.deepEqual(row.turns.map(turn=>turn.messageID),['msg_1','msg_2']);
  assert.equal(row.turns[1].draft_check.observed_line_breaks,5);
  assert.equal(row.turns[1].draft_check.matches,true);
  assert.equal(calls[1].prompt,c.input.prompt);
  assert.equal(row.turns[1].visible_text,'BOX-281');
  if(scenario==='route-return'){
    const turn=row.turns[1],gaps=turn.route_interruptions;
    assert.equal(gaps?.length,1);
    assert.ok(gaps[0].restored_at>gaps[0].started_at);
    assert.equal(turn.stop_attempted_at,undefined);
    assert.equal(row.flow_recovery,undefined);
    assert.ok(turn.desktop_reply_readback.ended_at>=gaps[0].restored_at);
  }
  if(scenario==='no-id'){
    assert.equal(row.grading.business,'passed');
    assert.equal(row.grading.evidence,'partial');
    assert.deepEqual(row.grading.submissions.map(s=>[s.delivery,s.operation]),[
      ['confirmed','absent'],['confirmed','absent']]);
    assert.ok(row.turns.every(t=>!t.operationId && t.desktop_reply_readback.status==='confirmed'));
    const summary=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
    assert.equal(summary.counts.operationIdAbsent,2);
    assert.equal(summary.counts.deliveryConfirmed,2);
    assert.equal(summary.cases[0].strictPassed,false);
    return;
  }
  assert.equal(row.turns[1].operationId,'op_'+'2'.repeat(64));
  assert.equal(row.turns[1].operation_id_source,'response_header');
  assert.deepEqual(row.turns[1].requested_model,{providerID:'fixture',modelID:scenario==='plain'?'fixture':'chat'});
  const acceptanceStages=row.desktop_stages.filter(stage=>stage.name==='http-acceptance');
  assert.deepEqual(acceptanceStages.map(stage=>stage.status),['completed','completed']);
  assert.ok(acceptanceStages[1].elapsed_ms>=600);
  assert.equal(row.turns[1].tools[0].owner_messageID,'msg_2');
  assert.equal(row.turns[1].tools[0].input.filePath,'fixture.txt');
  assert.equal(row.turns[1].tools[0].output,'scoped fixture output');
  const receipt=await readFile(path.join(result.dir,'cases/SES-02',row.turns[1].engine_receipt),'utf8');
  assert.match(receipt,/scoped fixture output/);
  assert.doesNotMatch(receipt,/excluded-private-part|msg_1|asst_1/);
  assert.equal(workspaces[0].path,row.workspace);
  assert.ok(!JSON.stringify(row).includes('fixture-local'));
  const events=await readFile(path.join(result.dir,'events.ndjson'),'utf8');
  assert.ok(events.includes('op_'+'2'.repeat(64)));assert.doesNotMatch(events,/fixture-local/);
  assert.match(await readFile(path.join(result.dir,'报告.md'),'utf8'),/SES-02/);
  if(keep){
    const note='采集演示：专用隐藏 Electron 测试窗口与受控本地模型回执。此记录用于验证自动化项目，不计入 MobileWork 产品成绩。';
    for(const rel of ['run.json','cases/SES-02/result.json']){
      const f=path.join(result.dir,rel),data=JSON.parse(await readFile(f,'utf8'));
      await writeFile(f,JSON.stringify({scope:'synthetic-electron-demo',description:note,...data},null,2)+'\n');
    }
    const f=path.join(result.dir,'报告.md');
    await writeFile(f,'> '+note+'\n\n'+await readFile(f,'utf8'));
    console.log('保留采集演示 '+result.dir);
  }
});
