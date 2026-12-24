import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNetworkObserver, observeEngine, reconcileCapturedPromptReceipts,
  pendingAcceptedDesktopSettlement, desktopTransitionGuard } from '../src/dev-observation.mjs';
import { submittedRequests, reconcileSubmission } from '../src/dev-turn.mjs';
import { describeSubmission, assertPromptDispatch, findAcceptedPromptRequest, findPromptReceipt,
  findReadablePrompt, recoveryFromHeaders, operationStatus } from '../src/submission-receipt.mjs';
import { recordDirectReceipt, observeDirectUser } from '../src/special-interaction.mjs';
import { gradeCase, passesStrictCase } from '../src/grade.mjs';
import { present, writeReport } from '../src/report.mjs';
import { summarizeFlowMetrics } from '../src/flow-metrics.mjs';

const origin='http://127.0.0.1:1234';
const url=origin+'/workspace/ws_test/mobilecoder/session/ses_test/prompt_async';
const operationId='op_'+'a'.repeat(64);
const op={'X-MW-Operation-Id':operationId};
const recover=value=>({'X-MobileWork-Run-Recovery':value});
const ws='ws_test';
function capture(headers={},extra={},late=false) {
  const rows=[];
  const net=createNetworkObserver(()=>{});
  net.scope(origin,[ws],rows);
  const requestId='1234.98';
  net.observe('Network.requestWillBeSent',{requestId,wallTime:1,timestamp:1,
    request:{method:'POST',url,headers:{'x-request-id':'not-an-operation'},postData:JSON.stringify({messageID:'msg_test'})}});
  const extraInfo=()=>net.observe('Network.responseReceivedExtraInfo',{requestId,statusCode:204,headers:extra});
  if(!late)extraInfo();
  net.observe('Network.responseReceived',{requestId,timestamp:1.01,response:{url,status:204,headers}});
  net.observe('Network.loadingFailed',{requestId,errorText:'net::ERR_ABORTED'});
  const turn={index:1,started_at:900,submitted_at:950,status:'completed',desktop_submit_state:'settled',
    desktop_user_message_observed_at:1020,first_visible_observed_at:1100,engine_terminal_observed_at:1200,
    assistant_message_id:'msg_reply',ended_at:1250,tools:[],text:'OK',visible_text:'OK',traceId:'b'.repeat(32)};
  reconcileSubmission(turn,submittedRequests({prompts:rows}));
  const row={transport:'desktop',case_id:'SES-01',run_id:'run',status:'completed',workspaceId:ws,workspace_network:rows,turns:[turn]};
  return {turn,row,rows,req:rows[0],extraInfo,net};
}
const job={case_id:'SES-01',run_id:'run',inputs:[],prompts:['say OK'],expected:{oracle:{answer:'OK'}}};
const bind=turn=>turn.engine_user_binding={sessionId:turn.sessionId,messageID:turn.messageID,observedAt:1025};
const msgs=[{info:{role:'user',id:'msg_test',sessionID:'ses_test'},parts:[]},
  {info:{role:'assistant',id:'msg_reply',sessionID:'ses_test',parentID:'msg_test',finish:'stop',time:{created:1040,completed:1200}},
    parts:[{type:'text',text:'OK'}]}];
async function temp(t){
  const p=await mkdtemp(join(tmpdir(),'mw-submission-'));
  t.after(()=>rm(p,{recursive:true,force:true}));
  return p;
}

test('a missing response ID preserves business checks and a separately verified engine delivery',async t=>{
  const {turn,req,rows,row}=capture();
  assert.deepEqual(req.operation_header,{extra:'absent',response:'absent'});
  assert.equal(findReadablePrompt(rows,ws,turn),null);
  const dir=await temp(t);
  await observeEngine(msgs,turn,async()=>{},dir);
  assert.equal(findReadablePrompt(rows,ws,turn),req);
  assert.equal(findPromptReceipt(rows,ws,turn),null);
  assert.equal(turn.operationId,null);
  row.grading=await gradeCase(job,row);
  assert.equal(row.grading.business,'passed');
  assert.equal(row.grading.evidence,'partial');
  assert.equal(row.grading.missing.length,1);
  assert.match(row.grading.missing[0],/响应未返回/);
  assert.equal(passesStrictCase(row),false);
  assert.equal(present(row).submissions[0].delivery,'confirmed');
  await writeReport(dir,{mode:'run',runId:'test',status:'completed'},[row]);
  const report=JSON.parse(await readFile(join(dir,'run.json'),'utf8'));
  assert.equal(report.counts.deliveryConfirmed,1);
  assert.equal(report.counts.operationIdAbsent,1);
  assert.equal(report.counts.operationIdConfirmed,0);
  const md=await readFile(join(dir,'报告.md'),'utf8');
  assert.match(md,/响应未返回.*原消息已投递/);
  turn.engine_user_binding.messageID='msg_other';
  assert.equal(findReadablePrompt(rows,ws,turn),null);
  assert.equal(describeSubmission(row,turn).delivery,'unconfirmed');
});

test('pause, stop, unknown and conflicting recovery signals never count as delivery or trigger a retry',()=>{
  for(const reason of ['paused-active-run','paused-permission','paused-interrupted','paused-tool','paused-question','stopped','unexpected']) {
    const {turn,rows,req,row}=capture(op,recover(reason));
    assert.ok(!turn.operationId);
    assert.equal(findAcceptedPromptRequest(rows,ws,turn),null);
    assert.equal(describeSubmission(row,turn).delivery,'not-dispatched');
    assert.equal(operationStatus(req),'not-applicable');
    assert.throws(()=>assertPromptDispatch(turn),err=>err.blocked && /^PROMPT_/.test(err.code) && !err.resend);
    const metric=summarizeFlowMetrics([row]).cases[0].turns[0].stages.submitToAccepted;
    assert.equal(metric.durationMs,null);
    turn.status=row.status='blocked';
    turn.desktop_submit_state='attempted';
    delete turn.engine_terminal_observed_at;
    assert.equal(pendingAcceptedDesktopSettlement(row),false);
    if(reason==='paused-active-run')assert.ok(desktopTransitionGuard([turn],row));
  }
  assert.equal(capture(recover('reattached'),recover('stopped')).turn.run_recovery,'conflict');
  assert.equal(recoveryFromHeaders(new Headers({'X-OpenWork-Run-Recovery':'stopped'})),'stopped');
  assert.equal(recoveryFromHeaders(new Headers(recover('paused-private-data'))),'paused-other');
});

test('late ExtraInfo revokes a provisional 204 on the original request even after reset',async()=>{
  const {row,req,turn,net,extraInfo,rows}=capture(op,recover('paused-active-run'),true);
  assert.equal(findPromptReceipt(rows,ws,turn),req);
  net.reset();
  extraInfo();
  assert.equal(reconcileCapturedPromptReceipts(row),1);
  assert.equal(turn.run_recovery,'paused-active-run');
  assert.equal(turn.operationId,null);
  assert.equal(findPromptReceipt(rows,ws,turn),null);
  assert.equal(reconcileCapturedPromptReceipts(row),0);
  assert.equal((await gradeCase(job,row)).business,'unverified');
  assert.equal(capture({}, {...recover('reattached'),'X-OpenWork-Run-Recovery':'stopped'}).turn.run_recovery,'conflict');
});

test('reattachment requires the original engine user and cannot count as a new dispatch',async()=>{
  const {row,turn,rows,req}=capture({...op,...recover('reattached')});
  assert.equal(findPromptReceipt(rows,ws,turn),null);
  assert.equal(describeSubmission(row,turn).delivery,'unconfirmed');
  bind(turn);
  assert.equal(findPromptReceipt(rows,ws,turn),req);
  assert.equal(describeSubmission(row,turn).delivery,'reattached');
  const stages=summarizeFlowMetrics([row]).cases[0].turns[0].stages;
  assert.equal(stages.submitToAccepted.durationMs,null);
  assert.equal(stages.submitToEngineTerminal.durationMs,null);
  turn.engine_user_binding.sessionId='ses_other';
  assert.equal(findReadablePrompt(rows,ws,turn),null);
  assert.equal(findAcceptedPromptRequest(rows,'other',turn),null);
  assert.equal((await gradeCase(job,row)).evidence,'partial');
});

test('a paused retry cannot obscure an accepted POST, two independent unnumbered 204s stay ambiguous',()=>{
  const {turn,rows,req}=capture();
  const other={...req,request_id:'retry',run_recovery:'paused-active-run'};
  rows.push(other);
  assert.equal(findAcceptedPromptRequest(rows,ws,turn),req);
  assert.deepEqual(submittedRequests({prompts:rows}),[req]);
  delete other.run_recovery;
  assert.equal(findAcceptedPromptRequest(rows,ws,turn),null);
  assert.equal(submittedRequests({prompts:rows}).length,2);
  bind(turn);
  assert.equal(findReadablePrompt(rows,ws,turn),null);
});

test('invalid, conflicting, unobserved and valid receipts are separate, strict gate stays intact',async()=>{
  assert.equal(operationStatus(capture({'x-mw-operation-id':'bad'}).req),'invalid');
  assert.equal(operationStatus(capture(op,{'x-mw-operation-id':'op_'+'b'.repeat(64)}).req),'conflict');
  assert.equal(operationStatus(capture({}, {},true).req),'unobserved');
  const {row,turn}=capture({},op);
  assert.equal(operationStatus(turn),'valid');
  row.grading=await gradeCase(job,row);
  assert.deepEqual(row.grading.missing,[]);
  assert.ok(passesStrictCase(row));
  row.grading={...row.grading,business:'unverified',checks:[
    {label:'WorkBuddy 官方评分',status:'unverified',detail:'未收到评分'}],missing:['缺少操作回执']};
  assert.match(present(row).verificationReason,/WorkBuddy 官方评分/);
});

test('direct engine channel cannot promote stopped 204 to accepted through a matching UI or user',()=>{
  const turn={index:1,sessionId:'ses_test',messageID:'msg_test',submit_channel:'desktop-loopback-engine',
    submitted_at:1000,submitted_part_ids:['prt_test'],prompt:'OK'};
  recordDirectReceipt(turn,ws,{status:204,workspaceId:ws,sessionId:'ses_test',messageID:'msg_test',run_recovery:'stopped',
    operationId,operation_id_source:'response_header'});
  assert.equal(turn.submission_receipt.operationId,null);
  assert.notEqual(turn.desktop_submit_state,'accepted');
  assert.equal(observeDirectUser([{info:msgs[0].info,parts:[{type:'text',id:'prt_test',text:'OK'}]}],turn),false);
  assert.throws(()=>assertPromptDispatch(turn),{code:'PROMPT_STOPPED'});
});
