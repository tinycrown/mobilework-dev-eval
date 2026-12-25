import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {advanceRetryRecovery, exerciseDesktopJob, findRetryRecoveryUser, reconcileSubmission} from '../src/dev-turn.mjs';
import {createNetworkObserver, desktopTransitionGuard, observeEngine, reconcileCapturedPromptReceipts,
  reconcileDesktopReply} from '../src/dev-observation.mjs';
import {findPromptReceipt} from '../src/submission-receipt.mjs';

const sessionId='ses_qa', workspaceId='ws_qa', prompt='同步日历状态';
const user=(id,created,text=prompt,sessionID=sessionId)=>({
  info:{role:'user',id,sessionID,time:{created}},parts:[{type:'text',text}]
});
const answer=(parentID,completed,failed=false)=>({
  info:{role:'assistant',id:parentID+'_reply',parentID,sessionID:sessionId,time:{completed},finish:'stop',
    ...(failed?{error:{name:'APIError',data:{isRetryable:true,metadata:{code:'ECONNRESET'}}}}:{})},
  parts:failed?[]:[{type:'text',text:'恢复成功'}]
});
const original=user('msg_a',1000),failure=answer('msg_a',5000,true),recovered=user('msg_b',6297);
const messages=[original,failure,recovered];
const receipt={workspaceId,sessionId,messageID:'msg_a',request_id:'r1',method:'POST',http_status:204,
  path:'/workspace/ws_qa/mobilecoder/session/ses_qa/prompt_async',started_at:1000,response_at:1100,
  operation_id_source:'response_header',operationId:'op_'+'b'.repeat(64)};
const turn=()=>({index:1,prompt,sessionId,messageID:'msg_a',status:'running',submitted_at:900,
  desktop_submit_state:'attempted',desktop_user_message_observed_at:1200});
const save=async()=>{};
async function folder(t) {
  const root=await mkdtemp(path.join(tmpdir(),'mw-retry-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}

test('engine retry keeps original 204, operation ID and error snapshot while binding the new DOM and engine reply',async t=>{
  const caseDir=await folder(t), active=turn();
  const read=async file=>JSON.parse(await readFile(path.join(caseDir,file),'utf8'));
  reconcileSubmission(active,[receipt]);
  await observeEngine(messages,active,save,caseDir);
  assert.equal(advanceRetryRecovery(active,messages,failure,15000,22000),'tracking');
  assert.equal(active.retry_recovery.first_error_at,5000);
  assert.equal(active.retry_recovery.first_error.data.metadata.code,'ECONNRESET');
  assert.equal(active.engine_terminal_observed_at,undefined);
  assert.equal(active.assistant_message_id,undefined);
  assert.equal(desktopTransitionGuard([active]).reason,'ENGINE_TERMINAL_UNCONFIRMED');
  reconcileSubmission(active,[receipt]);
  assert.equal(active.submission_correlation,'http+dom');
  assert.equal(active.messageID,'msg_b');
  assert.equal(active.submitted_message_id,'msg_a');
  assert.equal(findPromptReceipt([receipt],workspaceId,active),receipt);
  const current=[...messages,answer('msg_b',23000)];
  await observeEngine(current,active,save,caseDir);
  assert.equal((await read(active.retry_recovery.first_engine_receipt)).messageID,'msg_a');
  assert.equal((await read(active.engine_receipt)).messageID,'msg_b');
  assert.equal(active.engine_error,undefined);
  assert.equal(active.text,'恢复成功');
  assert.equal(active.retry_recovery.status,'completed');
  Object.assign(active,{status:'timeout',ended_at:24000,operationId:null});
  const row={status:'timeout',workspaceId,turns:[active],workspace_network:[receipt]};
  assert.equal(reconcileCapturedPromptReceipts(row),1);
  assert.equal(active.messageID,'msg_b');
  assert.equal(active.operationId,receipt.operationId);
  const hooks={firstMessages:current,readMessages:async()=>current,save,caseDir,readOutputs:async()=>[],
    signal:AbortSignal.timeout(3000),readReply:async(bound,assistantId)=>({
      stopped:true,userId:bound.messageID,assistantId,text:'恢复成功'})};
  const job={prompts:[prompt]};
  assert.equal(await reconcileDesktopReply(job,row,{...hooks,readMessages:async()=>[...current,user('msg_other',23500)]}),false);
  assert.equal(await reconcileDesktopReply(job,row,hooks),true);
  assert.equal(row.flow_recovery.evidence.messageID,'msg_b');
  assert.equal(row.flow_recovery.evidence.submitted_message_id,'msg_a');
  assert.equal(desktopTransitionGuard([active]),null);
});

test('match one subsequent same-session user inside the engine error window only',()=>{
  const find=(arr,windowMs)=>findRetryRecoveryUser(arr,sessionId,'msg_a',prompt,5000,windowMs);
  assert.equal(find(messages),recovered);
  assert.equal(find([...messages,user('msg_x',7000,prompt,'ses_other')]),recovered);
  assert.equal(find(messages,1296),null);
  assert.equal(find(messages,0),null);
  for(const other of [user('msg_b',undefined),user('msg_b',4999),user('msg_b',20001),user('msg_b',6300,'别题'),
      user('msg_a',6300),user('msg_b',6300,prompt,'ses_other')])assert.equal(find([original,failure,other]),null);
  assert.equal(find([failure,recovered]),null);
  assert.equal(find([...messages,user('msg_c',6400)]),null);
  assert.equal(find([recovered,original,failure]),null);
});

test('a second engine error ends the retry, and independent HTTP submissions stay ambiguous',()=>{
  const active=turn();
  assert.equal(advanceRetryRecovery(active,[original,failure],failure,15000,5200),'waiting');
  assert.equal(advanceRetryRecovery(active,messages,failure,15000,6500),'tracking');
  const second=answer('msg_b',6800,true);
  assert.equal(advanceRetryRecovery(active,[...messages,second],second,15000,7000),'failed');
  assert.equal(active.retry_recovery.status,'failed');
  assert.equal(active.retry_recovery.first_message_id,'msg_a');
  assert.equal(active.retry_recovery.detected_at,6500);
  reconcileSubmission(active,[receipt,{...receipt,messageID:'msg_b',request_id:'other'}]);
  assert.equal(desktopTransitionGuard([active]).reason,'SUBMISSION_AMBIGUOUS');
  assert.equal(findPromptReceipt([receipt],workspaceId,{...active,messageID:'msg_unrelated'}),null);
});

test('a later active user blocks even a settled and unchanged first error snapshot',async t=>{
  const active=turn(),caseDir=await folder(t);
  active.desktop_submit_state='settled';
  await observeEngine([original,failure],active,save,caseDir);
  const checksum=active.last_snapshot_sha256;
  await observeEngine(messages,active,save,caseDir);
  assert.equal(active.last_snapshot_sha256,checksum);
  assert.equal(desktopTransitionGuard([active]).reason,'RETRY_SETTLEMENT_UNCONFIRMED');
  await observeEngine([...messages,answer('msg_b',8200)],active,save,caseDir);
  assert.equal(desktopTransitionGuard([active]),null);
  assert.equal(advanceRetryRecovery(active,[original,failure],failure,1000,6001),'failed');
  assert.equal(desktopTransitionGuard([active]).reason,'RETRY_SETTLEMENT_UNCONFIRMED');
  assert.equal(desktopTransitionGuard([{...active,desktop_submit_state:'not-submitted'}]),null);
  assert.equal(desktopTransitionGuard([{...active,desktop_submit_state:'not-submitted',submission_correlation:'ambiguous-http'}]).reason,'SUBMISSION_AMBIGUOUS');
});

test('loadingFailed preserves CDP cancellation and original error details',()=>{
  const observer=createNetworkObserver(()=>{}),rows=[],origin='http://127.0.0.1:5000';
  observer.scope(origin,[workspaceId],rows);
  observer.observe('Network.requestWillBeSent',{requestId:'test',wallTime:1,request:{
    url:origin+'/workspace/ws_qa/mobilecoder/sandbox/session/ses_qa/approval/a1',method:'POST'}});
  observer.observe('Network.loadingFailed',{requestId:'test',errorText:'net::ERR_ABORTED',canceled:true});
  assert.equal(rows[0].canceled,true);
  assert.equal(rows[0].error,'net::ERR_ABORTED');
  assert.ok(rows[0].finished_at);
});

test('desktop loop reads recovered assistant twice, submits once and keeps the original receipt on final sampling',async t=>{
  const caseDir=await folder(t), row={turns:[]}, network=[];
  let submissions=0, visuals=0, sample;
  const client={async send(method,{expression}){
    if(method==='Input.insertText')return {};
    assert.equal(method,'Runtime.evaluate');
    let value=true;
    if(expression.includes('modelRejected:'))value={users:[],modelRejected:false};
    if(expression.includes('el.focus()'))value={focused:true,value:'',empty:true};
    if(expression.includes('function draftTextOrSubmit(')){
      value=prompt;
      if(expression.includes(',"'+prompt+'",true)')){
        submissions++;
        network.push({...receipt,started_at:Date.now(),response_at:Date.now()+1});
      }
    }
    if(expression.includes('!prior.includes'))value={id:'msg_a',route:'#/workspace/ws_qa/session/ses_qa',state:'matched'};
    if(expression.includes('.markdown-content.prose') && !expression.includes('function watchTranscript(')){
      assert.match(expression,/"msg_b_reply"/);
      assert.match(expression,/"msg_b"/);
      visuals++;
      value={text:'恢复成功',stopped:true};
    }
    return {result:{value}};
  }};
  await exerciseDesktopJob({
    job:{prompts:[prompt],attachments:[],permission_mode:'full',output_dir:caseDir,timeout_s:5},
    row,ws:{id:workspaceId},client,signal:AbortSignal.timeout(6000),network,save,
    registerSubmissionObserver:fn=>{sample=fn;},
    readEngine:async()=>{
      const active=row.turns[0];
      const data=active.messageID==='msg_a'?messages:[...messages,answer('msg_b',8100)];
      await observeEngine(data,active,save,caseDir);
      return data;
    }
  });
  sample();
  const [active]=row.turns;
  assert.equal(submissions,1);
  assert.equal(visuals,1);
  assert.equal(active.retry_recovery.status,'completed');
  assert.equal(active.desktop_reply_readback.status,'confirmed');
  assert.equal(active.status,'completed');
  assert.equal(active.messageID,'msg_b');
  assert.equal(active.submitted_message_id,'msg_a');
  assert.equal(active.submission_correlation,'http+dom');
  assert.equal(active.operationId,receipt.operationId);
  assert.equal(active.assistant_message_id,'msg_b_reply');
  assert.equal(active.text,'恢复成功');
  assert.equal(desktopTransitionGuard([active]),null);
});
