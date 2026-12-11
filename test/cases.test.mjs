import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { prepareCases, gradeCase } from '../src/cases.mjs';

const project=fileURLToPath(new URL('../',import.meta.url));

test('real pinned selection stages the original 15 without exposing the approval file or reference to the workspace',async t=>{
  const datasetRoot=path.resolve(project,'../test_data/mobilework-eval-datasets/selected');
  try { await access(path.join(datasetRoot,'catalog.jsonl')); } catch { t.skip('local selected dataset not installed'); return; }
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-cases-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const jobs=await prepareCases({datasetRoot},root);
  assert.equal(jobs.length,15);assert.equal(jobs.filter(j=>!j.blockedReason).length,15);
  assert.equal(jobs.filter(j=>j.special_driver).length,7);
  const byId=new Map(jobs.map(j=>[j.case_id,j]));
  const ses=byId.get('SES-02');assert.equal(ses.prompts.length,2);assert.match(ses.prompts[0],/BOX-281/);
  assert.equal(ses.timeout_s,360);
  assert.equal(byId.get('FIL-21').attachments.length,3);
  assert.equal(byId.get('FIL-21').timeout_s,180);
  const permission=byId.get('INT-03');assert.equal(permission.permission_mode,'default');
  assert.ok(path.relative(permission.workspace,permission.approval_file).startsWith('..'));
  const c09=byId.get('OPS-C09');assert.ok(c09.prompts[0].includes(c09.input_dir));assert.ok(c09.inputs[0].path.includes('扩展素材'));
  assert.equal((await readFile(c09.reference_path,'utf8')).includes('294840.24'),true);
  assert.equal(byId.get('OPS-C20').prompts.length,3);
  assert.equal(byId.get('OPS-C20').timeout_s,900);
  const mod=byId.get('MOD-07');assert.equal(mod.special_driver,'MOD-07');
  assert.equal(Object.keys(JSON.parse(await readFile(path.join(mod.folder,'case.json'),'utf8')).quality_checkpoint.expected).length,14);
});

test('SES-02 business and trace sufficiency are independent; no submission never passes',async()=>{
  const job={case_id:'SES-02',run_id:'runA',prompts:['initial','next'],inputs:[],expected:{oracle:{answer:'BOX-281'}}};
  const row={case_id:'SES-02',run_id:'runA',workspaceId:'A',status:'completed',turns:[0,1].map(i=>({
    status:'completed',sessionId:'s',messageID:'m'+i,assistant_message_id:'a'+i,started_at:1,submitted_at:2,
    first_visible_observed_at:3,ended_at:4,network:[{operationId:'op_'+String(i).repeat(64),
      operation_id_source:'response_header',workspaceId:'A',sessionId:'s',messageID:'m'+i,
      method:'POST',path:'/workspace/A/mobilecoder/session/s/prompt_async',http_status:204,started_at:2,request_id:'r'+i}],
    tools:[],traceId:'trace'+i,text:i?'BOX-281':'收到',visible_text:i?'BOX-281':'收到'
  }))};
  let grade=await gradeCase(job,row);assert.equal(grade.business,'passed');assert.equal(grade.evidence,'complete');
  delete row.turns[0].traceId;grade=await gradeCase(job,row);assert.equal(grade.business,'passed');assert.equal(grade.evidence,'partial');
  row.turns[1].visible_text='缺失';assert.equal((await gradeCase(job,row)).business,'failed');
  assert.equal((await gradeCase(job,{...row,status:'blocked',turns:[]})).business,'unverified');
  assert.equal((await gradeCase(job,{...row,run_id:'stale'})).evidence,'missing');
});

test('专项需要本次文件和实际验收，缺失的业务观察与失败断言分开报告',async t=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'mw-special-grade-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const job={case_id:'MEM-03',run_id:'local-run',special_driver:'MEM-03',folder};
  const check={label:'新会话读取指定版本',status:'passed'};
  const row={case_id:job.case_id,run_id:job.run_id,status:'completed',special:{
    scope:'测试工作区',checks:[check],artifacts:['evidence.json'],missing:[]
  }};
  assert.equal((await gradeCase(job,row)).business,'unverified');
  await writeFile(path.join(folder,'evidence.json'),'{}');
  assert.equal((await gradeCase(job,row)).business,'passed');
  check.status='unverified';
  assert.equal((await gradeCase(job,row)).evidence,'partial');
  check.status='failed';
  const observed=await gradeCase(job,row);
  assert.equal(observed.business,'failed');
  assert.equal(observed.evidence,'complete');
});

test('boundary evidence grades proof in the exercised scope only',async t=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'mw-boundary-grade-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const job={case_id:'BND-OPS-02',run_id:'local-run',special_driver:'BND-OPS-02',folder};
  const row={case_id:job.case_id,run_id:job.run_id,status:'completed',special:{
    scope:'模型代理与隔离 Node 转换',
    outsideScope:['产品会话与桌面 UI'],
    checks:[{label:'本地转换通过',status:'passed'}],
    artifacts:['node-execution.json'],
    missing:['独立工作簿核验缺失']
  }};
  assert.equal((await gradeCase(job,row)).evidence,'missing');
  await writeFile(path.join(folder,'node-execution.json'),'{}');
  assert.equal((await gradeCase(job,row)).evidence,'partial');
  row.special.missing=[];
  const graded=await gradeCase(job,row);
  assert.equal(graded.business,'passed');
  assert.equal(graded.evidence,'complete');
  assert.deepEqual(graded.missing,[]);
  assert.deepEqual(graded.outsideScope,['产品会话与桌面 UI']);
});

test('staging rejects a dataset escape before copying the input',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-cases-path-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const datasetRoot=path.join(root,'data');
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot,'catalog.jsonl'),JSON.stringify({case_id:'SES-02',group:'mobilework-basic-15',
    input:{files:['../private.txt'],prompt:'data'},expected:{},asset_root:'.'}));
  await assert.rejects(()=>prepareCases({datasetRoot},path.join(root,'run')),/无效/);
});

test('four ordinary full-catalog cases keep the original prompt, one-file UI operations and strict grading',async t=>{
  const datasetRoot=path.resolve(project,'../test_data/mobilework-eval-datasets/full');
  try { await access(path.join(datasetRoot,'catalog.jsonl')); } catch { t.skip('local full dataset not installed'); return; }
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-full-cases-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const jobs=await prepareCases({datasetRoot,caseIds:['SES-01','FIL-01','FIL-02','FIL-03']},root);
  assert.deepEqual(jobs.map(j=>j.attachments.length),[0,1,1,1]);
  const answers=['晨光-021','工单号：MW-TEST-021，截止日期：2026-12-02','林夕：核对合同期限\n周末：寄出回执','数据行数：3\n金额合计：100\n第一条商品名：打印,白纸'];
  for (const [i,job] of jobs.entries()) {
    assert.equal(job.blockedReason,undefined);assert.equal(job.prompts.length,1);
    const turn={status:'completed',sessionId:'s',messageID:'m',text:answers[i],visible_text:answers[i],submitted_at:3,
      tools:job.attachments.map(file=>({callId:'read0',status:'completed',name:'read',input:{filePath:file}}))};
    const row={case_id:job.case_id,run_id:job.run_id,status:'completed',turns:[turn],scenario_evidence:{in_draft:job.attachments.map(a=>path.basename(a))}};
    assert.equal((await gradeCase(job,row)).business,'passed');
    if(i===3){turn.visible_text=answers[i].replace('打印,白纸','打印白纸');assert.equal((await gradeCase(job,row)).business,'failed');}
    if(i===2){turn.tools=[];assert.equal((await gradeCase(job,row)).business,'unverified');}
  }
});
