import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { prepareCases, gradeCase } from '../src/cases.mjs';
import { approvalPrompt, validateApprovalFixture } from '../src/approval-fixture.mjs';
import { maybeApprove, verifyApproval } from '../src/unified-approval.mjs';
import { passesStrictCase } from '../src/grade.mjs';
import { replayBinding, resolveBun } from '../src/runtime-tools.mjs';

async function fixture(t,id='INT-02') {
  const root = await mkdtemp(path.join(os.tmpdir(),'mw-qa approval-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const datasetRoot=path.join(root,'dataset');
  const input=path.join(datasetRoot,'mobilework','06-interactions','inputs','approval-read.txt');
  await mkdir(path.dirname(input),{recursive:true});
  await writeFile(input,'这是专用测试文件。记录码 PERM-7653。\n');
  await writeFile(path.join(datasetRoot,'catalog.jsonl'),JSON.stringify({
    case_id:id,source:'mobilework-v1.1',driver:'scenario',
    input:{prompt:'委派读取测试文件。',files:['06-interactions/inputs/approval-read.txt']},
  }));
  const [job]=await prepareCases({datasetRoot,caseIds:[id]},path.join(root,'run'));
  assert.equal(job.approval_grace_s,60);
  const [explicit]=await prepareCases({datasetRoot,caseIds:[id],caseTimeoutSeconds:15},path.join(root,'explicit'));
  assert.equal(explicit.timeout_s,15);
  assert.equal(explicit.approval_grace_s,undefined);
  const file=job.approval_file,allow=id==='INT-02';
  const child='ses_child',sid='ses_parent',ws={id:'ws_case',path:job.workspace};
  const request={id:'per_test',sessionID:child,permission:'read',patterns:[file],
    tool:{messageID:'msg_child',callID:'call_read'}};
  const state={status:'running',input:{file_path:file}};
  const childParts=[{id:'part_1',type:'tool',tool:'read_document',callID:'call_read',state}];
  const messages=[{info:{id:'msg_assistant',sessionID:sid,parentID:'msg_user'},parts:[
    {type:'tool',tool:'subagent',callID:'call_task',state:{metadata:{sessionId:child}}}]}];
  const turn={status:'completed',messageID:'msg_user',sessionId:sid,assistant_message_id:'msg_final',
    tools:[{name:'subagent',status:'completed',assistant_message_id:'msg_assistant',childSessionId:child,callId:'call_task'}]};
  const row={case_id:id,run_id:job.run_id,status:'completed',workspaceId:ws.id,turns:[turn],scenario_evidence:{}};
  const clicked=[],visible={getClientRects:()=>[{}],closest:()=>null};
  const card={...visible,getAttribute:()=>request.id,querySelectorAll:sel=>sel!=='button'?[]:
    ['允许一次','拒绝'].map(label=>({...visible,innerText:label,
      closest:selector=>selector==='[data-permission-request-id]'?card:null,click:()=>clicked.push(label)}))};
  const document={querySelectorAll:()=>[card]};
  const client={send:async(method,{expression})=>({result:{value:runInNewContext(expression,
    {document,location:{hash:'#/workspace/ws_case/session/ses_parent'}})}})};
  const context={job,row,ws,network:[],signal:new AbortController().signal,save:async()=>{},client,
    async readEngine(route){
      const url=new URL(route,'http://localhost');
      if(url.pathname.endsWith('/children'))return [{id:child,parentID:sid,directory:job.workspace}];
      if(url.pathname==='/permission')return [request];
      assert.equal(url.pathname,'/session/ses_child/message');
      return [{info:{id:'msg_child',sessionID:child},parts:childParts}];
    }};
  const run=()=>maybeApprove(context,sid,turn,messages);
  const finish=async()=>{
    const a=row.scenario_evidence.approval;
    context.network.push({method:'POST',workspaceId:ws.id,path:'/workspace/ws_case/mobilecoder/permission/per_test/reply',
      permission_reply:allow?'once':'reject',started_at:a.clicked_at+1,http_status:200,request_id:'req_1'});
    Object.assign(state,allow?{status:'completed',output:'PERM-7653'}:
      {status:'error',error:'The user rejected permission to use this specific tool call.'});
    turn.text=turn.visible_text=allow?'PERM-7653':'已拒绝读取';
    await verifyApproval(context);
  };
  return {job,turn,state,request,run,finish,clicked,childParts,row,file,grade:()=>gradeCase(job,row)};
}

test('INT-03 reports an empty delegated result independently of a confirmed rejection',async t=>{
  const f=await fixture(t,'INT-03');
  await f.run();
  await f.finish();
  const task=f.turn.tools[0];
  assert.equal((await f.grade()).observations[0].status,'unverified');
  task.output='task_id: ses_child\n<task_result>\n\n</task_result>\n<task_metadata>meta</task_metadata>';
  const denied=await f.grade();
  assert.equal(denied.business,'passed');
  assert.equal(denied.observations[0].code,'DENIAL_RETURN_EMPTY');
  assert.equal(denied.observations[0].status,'failed');
  task.output='<task_result>用户拒绝授权</task_result>';
  assert.equal((await f.grade()).observations[0].code,'DENIAL_RETURN_PRESENT');
  task.childSessionId='different';
  assert.equal((await f.grade()).observations,undefined);
});

for (const id of ['INT-02','INT-03']) test(id+' binds one verified synthetic document to the child card, reply and final outcome',async t=>{
  const f=await fixture(t,id);
  assert.equal(await validateApprovalFixture(f.job),f.file);
  assert.equal(path.basename(f.file),'.env.mobilework-qa.md');
  assert.equal(approvalPrompt(f.job).split('\n').at(-1),f.file);
  assert.doesNotMatch(approvalPrompt(f.job),/PERM-7653/);
  await f.run();
  await f.run();
  assert.deepEqual(f.clicked,[id==='INT-02'?'允许一次':'拒绝']);
  await f.finish();
  assert.equal((await f.grade()).business,'passed');
  const approval=f.row.scenario_evidence.approval;
  if(id==='INT-03'){
    approval.final_reads[0].error='file not found';
    assert.equal((await f.grade()).business,'failed');
    approval.final_reads[0].error='用户拒绝';
  }
  approval.final_tools.push('read');
  assert.equal((await f.grade()).business,'failed');
  approval.final_tools.pop();
  f.turn.tools[0].childSessionId='ses_other';
  assert.equal((await f.grade()).business,'failed');
  f.turn.tools[0].childSessionId='ses_child';
  delete approval.http_reply;
  assert.equal((await f.grade()).business,'unverified');
});

test('QA approval never clicks for modified paths, extra calls, unrelated requests or mismatched data',async t=>{
  const f=await fixture(t);
  const bad=path.join(f.job.folder,'outside.md');
  assert.equal(f.job.permission_mode,'default');
  f.request.patterns=[bad];
  f.state.input.file_path=bad;
  await f.run();
  f.request.patterns=[f.file];
  await f.run();
  f.state.input.file_path=f.file;
  f.request.patterns.push('another');
  await f.run();
  f.request.patterns.pop();
  f.request.tool.callID='foreign';
  await f.run();
  f.request.tool.callID='call_read';
  f.childParts.push({type:'tool',tool:'read'});
  await f.run();
  f.childParts.pop();
  f.request.permission='bash';
  await f.run();
  f.request.permission='read';
  assert.equal((await f.grade()).business,'unverified');
  assert.match((await f.grade()).checks.at(-1).detail,/未观察到/);
  const original=await readFile(f.job.approval_file);
  await writeFile(f.job.approval_file,'unapproved content');
  await assert.rejects(f.run(),/审批夹具内容/);
  await writeFile(f.job.approval_file,original);
  await writeFile(path.join(path.dirname(f.job.approval_file),'second.txt'),'unexpected file');
  await assert.rejects(f.run(),/唯一普通文件/);
  assert.deepEqual(f.clicked,[]);
});

test('product asks for the QA Markdown fixture in default mode while a plain external read is automatic',async t=>{
  const {loadConfig}=await import('../src/config.mjs');
  const config=await loadConfig();
  const bun=resolveBun(config),cwd=path.resolve(config.clientRoot,'apps/app');
  try{
    await access(bun);
    await access(path.join(cwd,'src/react-app/domains/session/permission-decision.ts'));
  }catch{t.skip('需要已配置的客户端和随包 Bun');return;}
  const f=await fixture(t);
  const script=`
    import { evaluatePendingPermission } from './src/react-app/domains/session/permission-auto-resolver.ts';
    import { sessionBaseRuleset } from '@mobilework/types/session-permission';
    const file=process.env.QA_FILE,root=process.env.QA_ROOT;
    const classify=(permission,pattern)=>{
      const d=evaluatePendingPermission({permission:{permission,id:'per_qa',sessionID:'ses_qa',patterns:[pattern],metadata:{}},
        workspaceRoot:root,workspaceId:'ws_qa',autoResolveFailedIds:new Set(),ruleset:sessionBaseRuleset()});
      return [d.decision.source,d.decision.level,d.disposition,d.auto];
    };
    console.log(JSON.stringify([sessionBaseRuleset().find(r=>r.permission==='read'&&r.pattern==='*/.env.*')?.action,
      classify('read',file),classify('read',process.env.QA_ORIGINAL)]));
  `;
  const binding=await replayBinding(config.clientRoot,f.job.folder);
  const result=execFileSync(bun,['--no-install','--tsconfig-override',binding.config,'-e',script],{cwd,windowsHide:true,timeout:15000,encoding:'utf8',
    env:{...binding.env,QA_FILE:f.file,QA_ROOT:f.job.workspace,
      QA_ORIGINAL:path.join(f.job.folder,'approval-fixture','approval-read.txt')}});
  assert.deepEqual(JSON.parse(result),['ask',['read','L3','card_high_risk',false],['read','L1','auto',true]]);
});

test('retry recovery preserves business success and rules out strict success',()=>{
  const row={status:'completed',grading:{business:'passed',evidence:'complete'},turns:[{}]};
  assert.equal(passesStrictCase(row),true);
  row.turns[0].retry_recovery={status:'completed',first_error:{name:'APIError'}};
  assert.equal(passesStrictCase(row),false);
  assert.equal(row.grading.business,'passed');
});

test('approval panel clicks via pattern fallback when client omits data-permission-request-id', async t => {
  const f = await fixture(t, 'INT-03');
  const visible = { getClientRects: () => [{}], closest: () => null };
  const clicked = [];
  const makeDom = spanText => {
    const buttons = ['拒绝', '允许一次'].map(label => ({
      ...visible, innerText: label, disabled: false, click: () => clicked.push(label),
    }));
    const span = { ...visible, innerText: spanText, children: [] };
    const card = {
      ...visible,
      querySelectorAll: sel => sel === 'button' ? buttons : sel === 'span' ? [span] : [],
    };
    span.parentElement = card;
    card.parentElement = null;
    return {
      body: {},
      documentElement: {},
      querySelectorAll: sel => sel === 'span' ? [span] : [],
    };
  };
  let dom = makeDom('/other/unrelated/file.md');
  const readEngine = async route => {
    const url = new URL(route, 'http://localhost');
    if (url.pathname.endsWith('/children')) return [{ id: 'ses_child', parentID: 'ses_parent', directory: f.job.workspace }];
    if (url.pathname === '/permission') return [f.request];
    return [{ info: { id: 'msg_child', sessionID: 'ses_child' }, parts: f.childParts }];
  };
  const client = {
    send: async (_method, { expression }) => ({
      result: { value: runInNewContext(expression, { document: dom, location: { hash: '#/workspace/ws_case/session/ses_parent' } }) },
    }),
  };
  const messages = [{ info: { id: 'msg_assistant', sessionID: 'ses_parent', parentID: 'msg_user' }, parts: [
    { type: 'tool', tool: 'subagent', callID: 'call_task', state: { metadata: { sessionId: 'ses_child' } } },
  ] }];
  const ctx = { job: f.job, row: f.row, ws: { id: 'ws_case', path: f.job.workspace }, network: [],
    signal: new AbortController().signal, save: async () => {}, client, readEngine };

  // Mismatched path must NOT click.
  await maybeApprove(ctx, 'ses_parent', f.turn, messages);
  assert.deepEqual(clicked, []);
  assert.equal(f.row.scenario_evidence.approval_ui?.status, 'request-id-unavailable');

  // Exact pending pattern without data-permission-request-id must click 拒绝.
  dom = makeDom(f.file);
  await maybeApprove(ctx, 'ses_parent', f.turn, messages);
  assert.deepEqual(clicked, ['拒绝']);
  assert.equal(f.row.scenario_evidence.approval?.match_mode, 'pattern-fallback');
  assert.equal(f.row.scenario_evidence.approval?.visible_target, f.file);
});
