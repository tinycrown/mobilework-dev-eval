import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeReport } from '../src/report.mjs';

test('SSE report distinguishes prior releases from post-cleanup observations', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mobilework-sse-report-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const prior={connectionId:19,slot:'released',releaseBeforeDeleteMs:380};
  const state={runId:'sse-report',mode:'run',status:'completed',workspaceCleanupHistory:[
    {action:'cleaned',completedDesktopCount:2,removed:2,sse:[
      {workspaceId:'ws_a',state:'released-before-cleanup',observedMs:8000,previousStreams:[prior],streams:[]},
      {workspaceId:'ws_b',state:'released',observedMs:8000,streams:[{connectionId:20,slot:'released',releaseFromDeleteMs:9}]},
    ]},
  ]};
  await writeReport(dir,state,[]);
  const report=await readFile(path.join(dir,'报告.md'),'utf8');
  assert.match(report,/ws_a.*19.*清理前已归还.*提前 380/);
  assert.match(report,/ws_b.*20.*清理后已归还.*之后 9/);
});

test('report keeps flow, verification and late confirmation evidence independent', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mobilework-flow-report-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const state = {runId:'report-test',mode:'run',status:'completed',exitGate:'workflow'};
  const rows = [
    {case_id:'PASS', status:'completed', grading:{business:'passed', evidence:'complete'}},
    {case_id:'WRONG', status:'completed', grading:{business:'failed', evidence:'complete',
      checks:[{label:'金额不匹配',status:'failed'}]}},
    {case_id:'REVIEW', status:'completed', grading:{business:'passed', evidence:'complete',
      manualReview:[{label:'复盘对应原始事实',status:'pending',artifact:'report.md'}]}},
    {case_id:'TIMEOUT', status:'timeout', error:{message:'等待引擎终态超时'},
      grading:{business:'unverified',evidence:'partial',missing:['引擎终态']}},
    {case_id:'LATE', status:'completed', flow_recovery:{status:'completed',turnIndex:1,elapsed_ms:1850,
      original_turn:{status:'timeout',reason:'读回超时'}},
      grading:{business:'passed',evidence:'partial',missing:['请求链路 traceId']}}
  ].map(row=>({...row,run_id:'test-'+row.case_id}));
  const result = await writeReport(dir, state, rows);
  assert.equal(result.counts.completed, 4);
  assert.equal(result.counts.flowCompleted, 4);
  assert.equal(result.counts.verificationPassed, 1);
  assert.equal(result.counts.verificationFailed, 1);
  assert.equal(result.counts.verificationUnverified, 3);
  assert.equal(result.counts.strictPassed, 1);
  assert.deepEqual(result.cases.map(c=>[c.status,c.flowStatus,c.verificationStatus,c.strictPassed]), [
    ['completed','completed','passed',true], ['completed','completed','failed',false],
    ['completed','completed','unverified',false], ['timeout','timeout','unverified',false],
    ['completed','completed','unverified',false]
  ]);
  assert.equal(result.cases[1].flowReason, null);
  assert.equal(result.cases[1].verificationReason, '金额不匹配');
  assert.equal(result.cases[3].flowReason, '等待引擎终态超时');
  assert.equal(result.cases[3].verificationReason, '引擎终态');
  assert.deepEqual(result.cases[4].flowRecovery, rows[4].flow_recovery);
  const saved = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8'));
  assert.deepEqual(saved, result);
  const markdown = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.match(markdown, /退出码按流程完成状态判断/);
  assert.match(markdown, /流程状态 \| 流程原因 \| 结果验收 \| 验收原因/);
  assert.match(markdown, /执行结束 \| — \| 失败 \| 金额不匹配/);
  assert.match(markdown, /超时 \| 等待引擎终态超时 \| 待核验 \| 引擎终态/);
  assert.match(markdown, /待人工复核 复盘对应原始事实/);
  assert.match(markdown, /LATE \| 1 \| 超时 \| 读回超时 \| 执行结束 \| 1850/);
});
