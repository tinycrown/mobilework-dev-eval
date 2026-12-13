import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {pendingAcceptedDesktopSettlement, pendingDesktopReplyRecovery, readLateDesktopReply, reconcileDesktopReply} from '../src/dev-observation.mjs';
import {inventory} from '../src/dev-turn.mjs';

const workspaceId='ws_test';
const sessionId='ses_test';
const messageID='msg_last';
const assistantId='msg_answer';
const route='#/workspace/'+workspaceId+'/session/'+sessionId;

function candidate() {
  const ended_at=Date.now()-1000;
  const turn={index:2,status:'timeout',sessionId,messageID,submitted_at:ended_at-1000,ended_at,
    desktop_submit_state:'attempted',reason:'桌面读回超时',desktop_reply_readback:{status:'timeout',reason:'readback-budget'}};
  const receipt={method:'POST',path:'/workspace/'+workspaceId+'/mobilecoder/session/'+sessionId+'/prompt_async',
    workspaceId,sessionId,messageID,request_id:'request-last',started_at:turn.submitted_at+1,
    response_at:turn.submitted_at+50,http_status:204,operationId:'op_'+'a'.repeat(64),operation_id_source:'response_header'};
  const row={status:'timeout',workspaceId,workspace_network:[receipt],turns:[{index:1,status:'completed',sessionId},turn]};
  const job={prompts:['首轮','续问']};
  const terminal={info:{id:assistantId,role:'assistant',sessionID:sessionId,parentID:messageID,
    finish:'stop',time:{completed:ended_at-50}},parts:[{id:'part_text',type:'text',text:'晚到的最终正文'}]};
  const messages=[{info:{id:messageID,role:'user',sessionID:sessionId},parts:[]},terminal];
  const visual={userId:messageID,assistantId,text:'晚到的最终正文',stopped:true};
  return {job,row,turn,receipt,terminal,messages,visual};
}

test('late recovery requires all planned desktop turns and a unique captured 204 for the final original request',()=>{
  const {job,row,turn,receipt}=candidate();
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt});
  delete turn.desktop_reply_readback;
  // The catch path reaches this eligibility check before the campaign commits its case timeout.
  const runningCase={...row,status:'running',workspace_network:undefined};
  assert.deepEqual(pendingDesktopReplyRecovery(job,{...runningCase,status:'timeout',workspace_network:[receipt]}),{turn,receipt});
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt});
  assert.equal(pendingDesktopReplyRecovery({...job,prompts:[...job.prompts,'尚未发送']},row),null);
  assert.equal(pendingDesktopReplyRecovery({...job,special_driver:'any'},row),null);
  assert.equal(pendingDesktopReplyRecovery({...job,scenario_id:'permission'},row),null);
  for (const replacement of [
    {...turn,stop_requested:true}, {...turn,submission_correlation:'ambiguous-http'},
    {...turn,submit_request_id:'another-request'}, {...turn,status:'cancelled'},
  ]) assert.equal(pendingDesktopReplyRecovery(job,{...row,turns:[row.turns[0],replacement]}),null);
  for (const workspace_network of [[],[{...receipt,http_status:502}],[{...receipt,messageID:'msg_foreign'}],
    [receipt,{...receipt,request_id:'different-op',operationId:'op_'+'b'.repeat(64)}],
    [receipt,{...receipt,request_id:'no-op',operationId:undefined}]]) {
    assert.equal(pendingDesktopReplyRecovery(job,{...row,workspace_network}),null);
  }
  const retry={...receipt,request_id:'retry-204'};
  row.workspace_network.push(retry);
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt});
  turn.submit_request_id=retry.request_id;
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt:retry});
});

test('only supported desktop final drivers and scoped after-submit disconnects can recover an exact UI reply',()=>{
  const {job,row,turn,receipt}=candidate();
  for (const special_driver of ['FILE-DESKTOP-E2E','FLOW-SESSION-E2E']) {
    assert.deepEqual(pendingDesktopReplyRecovery({...job,special_driver},row),{turn,receipt});
  }
  row.status=turn.status='failed';
  row.error={code:'CDP_CONNECTION_LOST'};
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt});
  row.error={code:'WORKSPACE_CONNECTION_LOST'};
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt});
  row.error={code:'DESKTOP_TARGET_CLOSED'};
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
  row.error={code:'CDP_EVALUATION_ERROR'};
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
});

test('a late nonfinal 204 can hold the transition without passing an unsent round',()=>{
  const {job,row,turn}=candidate();
  row.turns=[turn];
  turn.index=1;
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
  assert.equal(pendingAcceptedDesktopSettlement(row),true);
  turn.submission_correlation='ambiguous-http';
  assert.equal(pendingAcceptedDesktopSettlement(row),false);
});

test('approval recovery waits for an observed terminal and excludes an unresolved pending request',()=>{
  const {job,row,turn,receipt}=candidate();
  job.scenario_id='permission-deny';
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
  turn.engine_terminal_observed_at=turn.ended_at-1;
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt});
  assert.equal(pendingDesktopReplyRecovery({...job,scenario_id:'workspace-switch-mid-turn'},row),null);
  const request_id='per_resource';
  row.scenario_evidence={pending_approval:{request_id},approval:{request_id,ui_request_id:request_id,
    parent_session_id:sessionId,parent_message_id:messageID,clicked_at:turn.submitted_at+250}};
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
  const reply={request_id:'permission-request',method:'POST',workspaceId,
    path:'/workspace/'+workspaceId+'/mobilecoder/permission/'+request_id+'/reply',
    permission_reply:'once',started_at:turn.submitted_at+260,http_status:204};
  row.workspace_network.push(reply);
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
  reply.permission_reply='reject';
  assert.deepEqual(pendingDesktopReplyRecovery(job,row),{turn,receipt});
  row.workspace_network.push({...reply,request_id:'duplicate-permission-reply'});
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
});

test('late DOM probe binds the session, latest visible user, exact assistant body and stopped state',()=>{
  const body={innerText:'恢复的正文',getClientRects:()=>[{}],closest:()=>null};
  const user={...body,dataset:{messageId:messageID}};
  const state={hash:route,workspaceId,users:[user],body,stop:[],approval:[],question:[]};
  const context={location:{get hash(){return state.hash;}},localStorage:{getItem(){return state.workspaceId;}},
    CSS:{escape:value=>value}, document:{querySelectorAll(selector){
      if (selector==='button[aria-label="停止"]') return state.stop;
      if (selector==='div[class*="--mw-question-panel-border"]') return state.question;
      if (selector.includes('[data-permission-request-id]')) return state.approval;
      if (selector.includes('[data-message-role="user"]')) return state.users;
      assert.match(selector,/\[data-message-id="msg_answer"\] \.markdown-content\.prose$/);
      return [state.body];
    }}, args:[route,workspaceId,messageID,assistantId]};
  const probe=()=>runInNewContext('('+readLateDesktopReply.toString()+')(...args)',context);
  assert.equal(probe()?.text,body.innerText);
  for (const [key,value] of Object.entries({hash:route+'_other',workspaceId:'ws_other',
    users:[user,{...user,dataset:{messageId:'msg_newer'}}],body:{...body,closest:()=>({hidden:true})},stop:[body],question:[body]})) {
    const old=state[key];state[key]=value;
    assert.equal(probe(),null,key);
    state[key]=old;
  }
  context.args.push(true);
  state.approval=[body];
  assert.equal(probe(),null);
});

test('late recovery revalidates terminal after the scoped UI read and records grading evidence without rewriting the timeout',async t=>{
  const {job,row,turn,receipt,terminal,messages,visual}=candidate();
  const dir=await mkdtemp(path.join(os.tmpdir(),'mw-late-desktop-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  job.output_dir=dir;
  await writeFile(path.join(dir,'result.txt'),'artifact');
  const operations=[];
  const recovered=await reconcileDesktopReply(job,row,{
    async readMessages(bound){assert.equal(bound,turn);operations.push('engine');return messages;},
    async readReply(bound,id){assert.equal(bound,turn);assert.equal(id,assistantId);operations.push('desktop');return visual;},
    async readOutputs(output){operations.push('inventory');return inventory(output);},
    async save(){},caseDir:dir,signal:new AbortController().signal,
  });
  assert.equal(recovered,true);
  assert.deepEqual(operations,['engine','desktop','engine','inventory']);
  assert.equal(row.flow_recovery.original_turn.reason,'桌面读回超时');
  assert.equal(row.flow_recovery.original_turn.desktop_reply_readback.status,'timeout');
  assert.equal(row.flow_recovery.evidence.request_id,receipt.request_id);
  assert.equal(row.flow_recovery.evidence.engine_completed_at,terminal.info.time.completed);
  assert.equal(row.flow_recovery.evidence.assistant_id,assistantId);
  assert.equal(turn.status,'completed');
  assert.equal(turn.desktop_submit_state,'settled');
  assert.equal(turn.desktop_reply_readback.late_confirmed,true);
  assert.equal(turn.first_visible_observed_at,undefined);
  assert.equal(turn.text,terminal.parts[0].text);
  assert.equal(turn.visible_text,visual.text);
  assert.deepEqual(turn.outputs.map(item=>item.name),['result.txt']);
  const recorded=JSON.parse(await readFile(path.join(dir,turn.engine_receipt),'utf8'));
  assert.equal(recorded.messages.at(-1).id,assistantId);
  assert.equal(row.status,'timeout'); // Campaign owns promotion of the complete case.
});

test('late recovery leaves the timeout in place for a changed, failed, or nonvisible terminal',async()=>{
  for (const reason of ['changed', 'failed', 'not-visible']) {
    const {job,row,turn,terminal,messages,visual}=candidate();
    let reads=0;
    const recovered=await reconcileDesktopReply(job,row,{
      async readMessages(){
        reads++;
        if (reason==='failed') return [messages[0],{...terminal,info:{...terminal.info,error:{name:'ModelError'}}}];
        if (reason==='changed' && reads===2) return [messages[0],{...terminal,parts:[{type:'text',text:'changed'}]}];
        return messages;
      },
      async readReply(){return reason==='not-visible' ? {...visual,text:' '} : visual;},
      async readOutputs(){assert.fail('an unverified turn cannot inventory the outputs');},
      async save(){assert.fail('an unverified turn cannot be promoted');},signal:new AbortController().signal,
    });
    assert.equal(recovered,false,reason);
    assert.equal(row.flow_recovery,undefined,reason);
    assert.equal(turn.status,'timeout',reason);
  }
});

test('late inventory or receipt persistence errors stay in verification after exact flow completion',async t=>{
  const {job,row,turn,messages,visual}=candidate();
  const dir=await mkdtemp(path.join(os.tmpdir(),'mw-late-evidence-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const caseDir=path.join(dir,'not-a-directory');
  await writeFile(caseDir,'blocks receipt path');
  turn.outputs=[{name:'earlier-snapshot.txt',bytes:1}];
  const recovered=await reconcileDesktopReply(job,row,{
    firstMessages:messages, async readMessages(){return messages;}, async readReply(){return visual;},
    async readOutputs(){throw Error('fixture inventory denied');},
    async save(){},caseDir,signal:new AbortController().signal,
  });
  assert.equal(recovered,true);
  assert.equal(turn.status,'completed');
  assert.equal(turn.engine_receipt,undefined);
  assert.ok(Number.isFinite(turn.engine_terminal_observed_at));
  assert.deepEqual(turn.outputs,[{name:'earlier-snapshot.txt',bytes:1}]);
  assert.deepEqual(row.verification_issues.map(issue=>issue.label),['迟到对账的产物快照','迟到对账的引擎回执']);
});

test('cancellation during verification still prevents late promotion',async()=>{
  const {job,row,turn,messages,visual}=candidate();
  const controller=new AbortController();
  const reason=Error('stop requested');
  await assert.rejects(reconcileDesktopReply(job,row,{
    async readMessages(){return messages;}, async readReply(){return visual;},
    async readOutputs(){controller.abort(reason);throw reason;},
    async save(){assert.fail('cancelled verification cannot promote a round');},signal:controller.signal,
  }),error=>error===reason);
  assert.equal(turn.status,'timeout');
  assert.equal(row.verification_issues,undefined);
});
