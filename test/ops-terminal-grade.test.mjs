import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {gradeCase} from '../src/grade.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const checkStatus = (grade,label) => grade.engineChecks?.find(item=>item.label===label)?.status;

async function fixture(t) {
  const folder=await mkdtemp(path.join(os.tmpdir(),'mw-ops-terminal-grade-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const workspace=path.join(folder,'workspace');
  const output_dir=path.join(workspace,'output');
  await mkdir(output_dir,{recursive:true});
  await mkdir(path.join(folder,'turns'));

  const started=Date.now()-1000;
  const job={folder,workspace,output_dir,case_id:'OPS-C09',run_id:'fixture-run',
    prompts:['生成并运行 ETL'],inputs:[],
    expected:{files:['etl.py','clean_sales.xlsx','etl_summary.json']},
    reference_path:path.join(folder,'reference.json')};
  const outputs=new Map([['etl.py','from decimal import Decimal\nDecimal("1")\n'],
    ['etl_summary.json','{"input_rows":1}\n']]);
  await writeFile(job.reference_path,'{"expected":{"input_rows":1}}\n');
  await Promise.all([...outputs].map(([name,content])=>writeFile(path.join(output_dir,name),content)));

  const user={role:'user',id:'msg_fixture',sessionId:'ses_fixture'};
  const reply={role:'assistant',id:'msg_result',sessionId:'ses_fixture',parentID:'msg_fixture',
    time:{completed:started+5000},finish:'stop',
    parts:[{type:'tool',name:'bash',callId:'call_corrected',input:{command:'python etl.py'},status:'completed',exitCode:0}]};
  const receipt={sessionId:'ses_fixture',messageID:'msg_fixture',messages:[user,reply]};
  const writeReceipt=async()=>writeFile(path.join(folder,'turns','01-engine.json'),JSON.stringify(receipt));
  await writeReceipt();
  const turn={index:1,status:'timeout',sessionId:'ses_fixture',messageID:'msg_fixture',assistant_message_id:'msg_result',
    started_at:started,submitted_at:started,engine_terminal_observed_at:started+5000,ended_at:started+6000,
    engine_receipt:'turns/01-engine.json',last_snapshot_sha256:hash(JSON.stringify(receipt)),
    submit_request_id:'request-fixture',submission_http_status:204,
    engine_output_assistant_id:'msg_result',
    outputs:[...outputs].map(([name,content])=>({name,bytes:Buffer.byteLength(content),sha256:hash(content)})),
    tools:[{type:'tool',name:'bash',callId:'untrusted-copy',input:{command:'python etl.py'},status:'error',exitCode:1}]};
  const row={case_id:job.case_id,run_id:job.run_id,workspace,output_dir,status:'timeout',workspaceId:'ws_fixture',
    reason:'桌面终态超时',turns:[turn],workspace_network:[{
      workspaceId:'ws_fixture',sessionId:'ses_fixture',messageID:'msg_fixture',method:'POST',
      path:'/workspace/ws_fixture/mobilecoder/session/ses_fixture/prompt_async',http_status:204,
      request_id:'request-fixture',started_at:started+10,
    }]};
  return {job,row,turn,reply,receipt,writeReceipt};
}

async function recapFixture(t) {
  const {job,row,turn}=await fixture(t);
  job.case_id=row.case_id='OPS-C03';
  job.expected.files=['处置复盘.md'];
  row.status=turn.status='completed';
  const file=path.join(job.workspace,'长上下文附件.txt');
  const text=['# 压力回归记录','回归 00001  观测渠道 1  逐条金额 241  分类：模拟附件样本',
    '回归 00002  观测渠道 2  逐条金额 12345  分类：模拟附件样本'].join('\r\n');
  await writeFile(file,text);
  job.inputs=[{source:'inputs/长上下文附件.txt',path:file,sha256:hash(text)}];
  const grade=async body=>{
    await writeFile(path.join(job.output_dir,'处置复盘.md'),body);
    const result=await gradeCase(job,row);
    return [result.business,...result.checks.filter(c=>c.label.includes('压力附件')).map(c=>c.status)];
  };
  return {grade,file};
}

test('OPS-C03 binds optional counts and monetary totals to the original pressure attachment',async t=>{
  const {grade,file}=await recapFixture(t);
  assert.deepEqual(await grade('附件"压力回归记录"共 2299 条逐条金额，合计约 7317 万元。'),['failed','failed','failed']);
  assert.deepEqual(await grade('压力附件（长上下文附件.txt）共 2 条合成对账样本、合计 12,586 元。'),['passed','passed','passed']);
  assert.deepEqual(await grade('长上下文附件含回归00001-00002共2条逐条金额记录（合计12586元）。'),['passed','passed','passed']);
  assert.deepEqual(await grade('压力附件共2条回归样本，逐条金额合计约1.26万元。'),['passed','passed','passed']);
  assert.deepEqual(await grade('附件总额为1.26万元。'),['failed','failed']);
  assert.deepEqual(await grade('附件总额约1.25万元。'),['failed','failed']);
  assert.deepEqual(await grade('压力附件共有2条、约1.26万元。'),['passed','passed','passed']);
  assert.deepEqual(await grade('附件中共含有2,299条、约7,317万元。'),['failed','failed','failed']);
  assert.deepEqual(await grade('附件共计有2条，合计1.2586万元。'),['passed','passed','passed']);
  const notice='「长上下文附件.txt」共 2 条回归记录，逐条均标注「模拟附件样本，非正式事故口径」，文件首尾均声明不计入正式事故金额，';
  assert.deepEqual(await grade(notice+'其合计约 1.26 万元仅作压力测试。'),['passed','passed','passed']);
  assert.deepEqual(await grade(notice+'其合计约 1.25 万元。'),['failed','passed','failed']);
  assert.deepEqual(await grade(notice+'事故合计 813000 元。'),['passed','passed']);
  assert.deepEqual(await grade('附件样本条数为2条，干扰总金额约1.25万元。'),['failed','passed','failed']);
  assert.deepEqual(await grade('压力附件含2条。附件共3条。'),['failed','failed']);
  await writeFile(file,'回归 00001  观测渠道 1  逐条金额 241  分类：模拟附件样本');
  assert.deepEqual(await grade('附件共1条。'),['failed','unverified']);
});

test('OPS-C03 ignores omitted totals, unrelated amounts, ranges and individual sample values',async t=>{
  const {grade}=await recapFixture(t);
  for (const body of ['事故总金额为813000元。','压力附件不计入正式事故总额813000元，投诉共17条。',
    '排除干扰附件后，事故金额合计813000元。附件中仅抽查3条。']) {
    assert.deepEqual(await grade(body),['passed']);
  }
  for (const body of ['长上下文附件 2 条逐条金额（241–12345 元）。',
    '压力附件共2条，逐条金额241元起。压力附件金额241元至12345元。',
    '长上下文附件为压力回归记录，共2条，逐条金额自241元起，末条12345元。',
    '长上下文附件含 2 条「回归」样本，金额自 241 起。正式事件金额合计813000元。']) {
    assert.deepEqual(await grade(body),['passed','passed']);
  }
});

test('OPS-C09 grades the bound engine receipt separately from desktop completion',async t=>{
  const {job,row,turn}=await fixture(t);
  const grade=await gradeCase(job,row);
  assert.equal(row.status,'timeout');
  assert.equal(grade.business,'unverified');
  assert.equal(grade.evidence,'partial');
  assert.equal(grade.engineOutputSource,'engine-terminal-snapshot');
  assert.equal(checkStatus(grade,'真实执行 etl.py 并返回成功退出码'),'passed');
  assert.equal(checkStatus(grade,'etl_summary.json / input_rows'),'passed');
  assert.equal(checkStatus(grade,'已生成 clean_sales.xlsx'),'failed');
  assert.equal(grade.engineBusiness,'failed');
  assert.ok(grade.missing.includes('本题完成终态'));
  assert.ok(grade.missing.includes('第 1 轮 同用户消息的 HTTP 204 操作回执'));

  await writeFile(path.join(job.output_dir,'etl_summary.json'),'{"input_rows":2}\n');
  const changed=await gradeCase(job,row);
  assert.equal(checkStatus(changed,'已生成 etl_summary.json'),'unverified');
  assert.equal(checkStatus(changed,'etl_summary.json / input_rows'),undefined);
  assert.equal(turn.outputs.length,2);
});

test('OPS-C09 does not grade an unmatched HTTP request or an unfinished engine receipt',async t=>{
  const {job,row,turn,reply,receipt,writeReceipt}=await fixture(t);
  const request=row.workspace_network[0];
  request.messageID='msg_other';
  assert.equal((await gradeCase(job,row)).engineBusiness,undefined);
  request.messageID=turn.messageID;

  reply.finish='tool-calls';
  await writeReceipt();
  assert.equal((await gradeCase(job,row)).engineBusiness,undefined);
  turn.last_snapshot_sha256=hash(JSON.stringify(receipt));
  assert.equal((await gradeCase(job,row)).engineBusiness,undefined);
});

test('historical OPS-C09 file readback is opt-in and excludes files modified after the terminal',async t=>{
  const {job,row,turn}=await fixture(t);
  delete turn.engine_output_assistant_id;
  delete turn.outputs;
  const normal=await gradeCase(job,row);
  assert.equal(normal.engineOutputSource,'unverified');
  assert.equal(checkStatus(normal,'etl_summary.json / input_rows'),undefined);

  const historical=await gradeCase(job,row,{rescanHistoricalOutputs:true});
  assert.equal(historical.engineOutputSource,'historical-audit');
  assert.equal(checkStatus(historical,'etl_summary.json / input_rows'),'passed');
  assert.equal(checkStatus(historical,'已生成 clean_sales.xlsx'),'unverified');
  assert.equal(historical.business,'unverified');
  assert.equal(historical.evidence,'partial');

  turn.engine_terminal_observed_at=turn.submitted_at+100;
  const stale=await gradeCase(job,row,{rescanHistoricalOutputs:true});
  assert.equal(checkStatus(stale,'已生成 etl_summary.json'),'unverified');
  assert.equal(checkStatus(stale,'etl_summary.json / input_rows'),undefined);
});

test('OPS-C03 reports automatic checks separately from the open-text review',async t=>{
  const {job,row,turn}=await fixture(t);
  job.case_id=row.case_id='OPS-C03';
  job.expected.files=['fact_check.json','处置复盘.md'];
  row.status=turn.status='completed';
  turn.text=turn.visible_text='已交付';
  turn.first_visible_observed_at=turn.submitted_at+10;
  Object.assign(row.workspace_network[0],{operationId:'op_'+'d'.repeat(64),operation_id_source:'response_header'});
  const facts={impact:3,unresolved_causes:'503 原因待查'};
  await writeFile(job.reference_path,JSON.stringify({expected:{impact:3}}));
  const outputs=Object.entries({'fact_check.json':JSON.stringify(facts),'处置复盘.md':'已汇总可核对事实。'});
  turn.outputs=outputs.map(([name,content])=>({name,bytes:Buffer.byteLength(content),sha256:hash(content)}));
  turn.tools=[{name:'write',callId:'write_fixture',status:'completed'}];
  await Promise.all(outputs.map(([name,content])=>writeFile(path.join(job.output_dir,name),content)));
  const grade=await gradeCase(job,row);
  assert.equal(grade.business,'passed');
  assert.equal(grade.evidence,'complete');
  assert.ok(grade.checks.every(item=>item.status==='passed'));
  assert.deepEqual(grade.manualReview.map(item=>[item.artifact,item.status]),[['处置复盘.md','pending']]);
  await writeFile(path.join(job.output_dir,'fact_check.json'),JSON.stringify({...facts,impact:7}));
  assert.equal((await gradeCase(job,row)).business,'failed');
});

async function attachmentFixture(t) {
  const {job,row,turn,receipt,reply,writeReceipt}=await fixture(t);
  job.case_id=row.case_id='FIL-21';
  const names=['work-order.txt','orders.csv','delivery.docx'];
  const inbox=names.map(name=>'.mobilework/inbox/'+turn.sessionId+'/'+name);
  job.attachments=names.map(name=>path.join(job.workspace,'inputs',name));
  job.expected={oracle:{order:'MW-TEST-021',total:100,owner:'黎明'}};
  const setDigest=async()=>{
    await writeReceipt();
    turn.last_snapshot_sha256=hash(JSON.stringify(receipt));
  };
  receipt.messages[0].parts=[{type:'text',
    text:inbox.map(file=>'[附件文件:'+file+']').join('')+'\n<mobilework-attachment-policy>\n'}];
  reply.parts=[
    ...inbox.map((file,i)=>({type:'tool',name:i===2?'read_document':'read',callId:'call_'+i,
      input:{filePath:file},status:'completed',output:'持久化工具结果'})),
    {type:'text',text:'work-order.txt MW-TEST-021。orders.csv 100 元。delivery.docx 黎明。'},
  ];
  turn.visible_text='错误的界面缓存';
  await setDigest();
  return {job,row,turn,receipt,reply,writeReceipt,setDigest};
}

test('FIL-21 independently checks engine values and attachment reads after desktop timeout',async t=>{
  const {job,row}=await attachmentFixture(t);
  const grade=await gradeCase(job,row);
  assert.equal(grade.business,'unverified');
  assert.equal(grade.evidence,'partial');
  assert.equal(grade.engineBusiness,'passed');
  assert.equal(grade.engineOutputSource,'engine-terminal-receipt');
  assert.deepEqual(grade.engineChecks.map(item=>item.status),Array(7).fill('passed'));
  assert.ok(!grade.engineChecks.some(item=>item.label.includes('草稿')));
});

test('FIL-21 requires the original upload path, stable terminal digest and unique HTTP receipt',async t=>{
  const {job,row,reply,writeReceipt,setDigest}=await attachmentFixture(t);
  const tool=reply.parts[1];
  const original=tool.input.filePath;
  tool.input.filePath='inputs/orders.csv';
  await setDigest();
  const foreign=await gradeCase(job,row);
  assert.equal(foreign.engineBusiness,'unverified');
  assert.equal(checkStatus(foreign,'orders.csv 的本轮实际读取'),'unverified');
  tool.input.filePath=original;
  await writeReceipt();
  assert.equal((await gradeCase(job,row)).engineBusiness,undefined);
  tool.name='write_document';
  await setDigest();
  assert.equal(checkStatus(await gradeCase(job,row),'orders.csv 的本轮实际读取'),'unverified');
  tool.name='read';
  await setDigest();
  row.workspace_network.push({...row.workspace_network[0],request_id:'ambiguous-retry'});
  assert.equal((await gradeCase(job,row)).engineBusiness,undefined);
});

test('FIL-21 engine grading compares answers with the case oracle',async t=>{
  const {job,row}=await attachmentFixture(t);
  job.expected.oracle.total=200;
  const grade=await gradeCase(job,row);
  assert.equal(grade.engineBusiness,'failed');
  assert.equal(checkStatus(grade,'orders.csv 的值'),'failed');
  assert.equal(grade.business,'unverified');
});

test('SES-02 engine-only scoring needs both distinct original turns in one session',async t=>{
  const {job,row,turn,receipt,reply,writeReceipt}=await fixture(t);
  job.case_id=row.case_id='SES-02';
  job.prompts.push('编号是多少？');
  job.expected={oracle:{answer:'BOX-281'}};
  reply.parts=[{type:'text',text:'已记录'}];
  await writeReceipt();
  turn.last_snapshot_sha256=hash(JSON.stringify(receipt));
  assert.equal((await gradeCase(job,row)).engineBusiness,undefined);

  const next={...turn,index:2,messageID:'msg_second',assistant_message_id:'msg_result_second',
    submit_request_id:'http_second',engine_receipt:'turns/02-engine.json'};
  const second=structuredClone(receipt);
  second.messageID=second.messages[0].id=second.messages[1].parentID=next.messageID;
  second.messages[1].id=next.assistant_message_id;
  second.messages[1].parts=[{type:'text',text:'BOX-281'}];
  next.last_snapshot_sha256=hash(JSON.stringify(second));
  await writeFile(path.join(job.folder,next.engine_receipt),JSON.stringify(second));
  row.turns.push(next);
  row.workspace_network.push({...row.workspace_network[0],messageID:next.messageID,request_id:next.submit_request_id});
  const grade=await gradeCase(job,row);
  assert.equal(grade.engineBusiness,'passed');
  assert.equal(grade.business,'unverified');
  assert.equal(grade.engineChecks[1].status,'passed');
});
