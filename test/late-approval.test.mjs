import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { isFixtureOutputRead } from '../src/approval-output-check.mjs';
import { checkLateApproval } from '../src/late-approval.mjs';
import { hasAutoApprovalFailure, passesStrictCase } from '../src/grade.mjs';

async function fixture(t) {
  const ws=await mkdtemp(path.join(os.tmpdir(),'mw-late-'));
  t.after(()=>rm(ws,{recursive:true,force:true}));
  const output=path.join(ws,'output');
  await mkdir(output);
  const files=['fact_check.json','处置复盘.md'];
  for(const name of files)await writeFile(path.join(output,name),'{}');
  const command='$p1="'+path.join(output,files[0])+'"; $p2="'+path.join(output,files[1])+'"; '+
    '$j=Get-Content $p1 -Raw -Encoding UTF8 | ConvertFrom-Json; '+
    'Write-Output ("金额=" + $j.incident_total_CNY + " 原因=" + $j.unresolved_causes[0].name); '+
    '$md=Get-Content $p2 -Raw -Encoding UTF8; $cn=($md.ToCharArray() | Where-Object {$_ -notmatch \'\\s\'}).Count; '+
    'Write-Output ("非空白字符数=" + $cn)';
  const turn={status:'timeout',sessionId:'ses_s',messageID:'msg_u',operationId:'op_'+'a'.repeat(64),
    submit_request_id:'request',submitted_at:10,submission_http_status:204,index:1};
  const prefix='/workspace/ws_test/mobilecoder';
  const network=[
    {request_id:'request',method:'POST',path:prefix+'/session/ses_s/prompt_async',workspaceId:'ws_test',
      sessionId:turn.sessionId,messageID:turn.messageID,http_status:204,operationId:turn.operationId,
      operation_id_source:'response_header',started_at:11,response_at:22},
    {request_id:'auto',method:'POST',path:prefix+'/permission/per_a/reply',workspaceId:'ws_test',
      permission_reply:'once',started_at:310000,finished_at:313100,error:'net::ERR_ABORTED'},
  ];
  const data={command,description:'校验本题产物'};
  const tool={type:'tool',callID:'call_1',tool:'bash',state:{input:data,status:'running'}};
  const messages=[{info:{id:'msg_u',role:'user',sessionID:'ses_s'}},
    {info:{id:'msg_a',role:'assistant',sessionID:'ses_s',parentID:'msg_u'},parts:[tool]}];
  const pending={id:'per_a',permission:'bash',patterns:['Get-Content $p1','','ConvertFrom-Json'],
    tool:{messageID:'msg_a',callID:'call_1'},sessionID:'ses_s'};
  const surface={stopped:true,pending:{kind:'permission',requestId:pending.id}};
  const calls={clicks:0,cleanup:0};
  const ctx={job:{case_id:'OPS-C03',expected:{files},workspace:ws,output_dir:output,permission_mode:'full'},
    ws:{id:'ws_test',path:ws},network,signal:new AbortController().signal,approvalAssist:true,
    readEngine:async route=>route==='/session/ses_s'?{id:'ses_s',directory:ws}:
      route.startsWith('/permission?')?[pending]:route.endsWith('/message')?messages:null,
    client:{async send(method,opts){
      assert.equal(method,'Runtime.evaluate');
      assert.match(opts.expression,/per_a/);
      calls.clicks++;
      return {result:{value:{status:'clicked',clicked_at:Date.now(),label:'允许一次'}}};
    }},
    save:async()=>{},cleanup:async()=>{calls.cleanup++;turn.approval_cleanup={status:'confirmed'};}};
  return {ctx,calls,data,pending,turn,tool,messages,surface,call:now=>checkLateApproval(ctx,turn,messages,surface,now)};
}

test('late QA approval uses original 204, scope proof and one click even with a blank pipeline fragment',async t=>{
  const {ctx,turn,calls,call}=await fixture(t);
  await call(314000);
  await call(315000);
  assert.equal(calls.clicks,1);
  assert.equal(turn.approval_assists[0].scopeProof,'verified-output-read');
  assert.equal(turn.approval_assists[0].phase,'late-settlement');
  assert.equal(turn.late_approvals.length,1);
  assert.equal(turn.late_approvals[0].auto_failed,true);
  assert.equal(passesStrictCase({status:'completed',turns:[turn],grading:{business:'passed',evidence:'complete'}}),false);
  ctx.network.push({...ctx.network[1],request_id:'manual',http_status:200,error:undefined});
  await call(360000);
  assert.equal(calls.cleanup,0);
  assert.equal(calls.clicks,1);
  assert.equal(turn.late_approvals[0].reason,'http-confirmed');
});

test('late observation respects opt-in, sandbox, unknown receipt, changed user, aborted or unrelated tools',async t=>{
  const {ctx,pending,turn,calls,call,surface,messages}=await fixture(t);
  ctx.approvalAssist=false;
  await call(315000);
  assert.equal(hasAutoApprovalFailure({turns:[turn]}),true);
  ctx.approvalAssist=true;
  surface.pending.kind='sandbox';
  await call(315100);
  surface.pending.kind='permission';
  ctx.network[0].operation_id_source='request_header';
  await call(315200);
  ctx.network[0].operation_id_source='response_header';
  messages.push({info:{role:'user',id:'msg_later',sessionID:turn.sessionId}});
  await call(315300);
  messages.pop();
  pending.tool.callID='call_another';
  await call(315400);
  pending.tool.callID='call_1';
  ctx.network[1].permission_reply='reject';
  await call(315500);
  ctx.network[1].permission_reply='once';
  turn.stop_requested=true;
  await call(315600);
  assert.deepEqual(calls,{clicks:0,cleanup:0});
});

test('blank command fragments cannot authorize another file, executable syntax, path traversal or file mutation',async t=>{
  const {ctx,data,turn,call,calls}=await fixture(t);
  assert.equal(await isFixtureOutputRead(ctx.job,data),true);
  for(const command of [data.command.replace('fact_check.json','other.json'), data.command+'; Set-Content $p1 0',
    data.command+'; Write-Output ("$(Get-Date)")',data.command+'; Get-Content "../fact_check.json"',
    data.command+'; Get-Content $md', data.command+'; Get-Content $p1 > copy',data.command+'; Get-Process',
    data.command+'; Write-Output ("bad"+$md.Substring(0))',data.command.replace('$p1=','$env:PATH=')]){
    assert.equal(await isFixtureOutputRead(ctx.job,{command}),false);
  }
  data.command+='; Set-Content $p1 0';
  await call(315000);
  assert.equal(turn.late_approvals[0].reason,'shell-outside-fixture-read');
  assert.deepEqual(calls,{clicks:0,cleanup:0});
  await call(345001);
  assert.deepEqual(calls,{clicks:0,cleanup:1});
  assert.equal(turn.late_approvals[0].status,'stopped');
});

test('a normal file request cannot ignore a blank pattern or missing failed POST',async t=>{
  const {ctx,pending,tool,turn,call,calls}=await fixture(t);
  pending.permission=tool.tool='read';
  pending.patterns=[path.join(ctx.job.output_dir,'fact_check.json'),''];
  await call(312000);
  assert.equal(turn.late_approvals[0].reason,'pattern-outside-fixture');
  pending.patterns.pop();
  ctx.network.pop();
  await call(350000);
  assert.deepEqual(calls,{clicks:0,cleanup:0});
});
