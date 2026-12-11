import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { runCampaign } from '../src/campaign.mjs';
import { loadConfig } from '../src/config.mjs';
import { recoveryCaseIds, localRecoveryCaseIds, recoverySuite } from '../src/recovery-catalog.mjs';
import { hasSpecialDriver } from '../src/special-cases.mjs';
import { writeReport } from '../src/report.mjs';

test('默认一键配置追加所有恢复用例，恢复计划支持独立生成', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-recovery-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await loadConfig();
  assert.equal(config.caseIds.length, 15 + recoveryCaseIds.length);
  assert.ok(recoveryCaseIds.every(id => config.caseIds.includes(id) && hasSpecialDriver(id)));
  assert.deepEqual(recoverySuite('local-recovery'), localRecoveryCaseIds);
  assert.equal(localRecoveryCaseIds.length, 8);
  assert.throws(() => recoverySuite('unknown'), /未知测试集/);

  const { dir, rows, exitCode, state } = await runCampaign({
    ...config, clientRoot: root, datasetRoot: path.join(root, 'missing-dataset'),
    outputDir: path.join(root, 'runs'), caseIds: recoverySuite('recovery'),
  }, {
    mode: 'plan', log: () => {},
    connect: () => assert.fail('生成计划不应连接桌面'),
  });
  assert.equal(exitCode, 0);
  assert.equal(state.dataset_sha256, null);
  assert.match(state.recovery_catalog_sha256, /^[a-f0-9]{64}$/);
  assert.ok(rows.every(row => row.status === 'planned'));
  assert.equal(rows.find(row => row.case_id === 'WS-ABA-LIVE').transport, 'desktop');
  const wsJob = JSON.parse(await readFile(path.join(dir, 'cases/WS-ABA-LIVE/job.json'), 'utf8'));
  assert.equal(wsJob.recovery_catalog_sha256, state.recovery_catalog_sha256);
  assert.ok(wsJob.peerWorkspace?.endsWith('workspace-B'));
  const saved = JSON.parse(await readFile(path.join(dir, 'cases/SES-SSE-LIVE/case.json'), 'utf8'));
  assert.equal(saved.source, 'mobilework-recovery');
  assert.match(saved.input.steps, /SSE/);
  const report = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8'));
  assert.equal(report.counts.total, 12);
});

test('报告独立统计条件未触发、环境受阻和实际断言失败', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'mw-recovery-report-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeReport(folder, { runId: 'test', mode: 'run', status: 'completed' }, [
    { case_id: 'SES-SSE-LIVE', status: 'precondition-unmet', grading: { business: 'unverified' } },
    { case_id: 'SES-RELOAD-LIVE', status: 'blocked', grading: { business: 'unverified' },
      desktop_stages: [{name:'personal-draft-check',status:'timeout',elapsed_ms:10000}] },
    { case_id: 'SES-STOP-MATRIX', status: 'completed', grading: { business: 'failed', evidence: 'complete' } },
    { case_id: 'SES-02', status: 'timeout',
      desktop_stages: [
        {name:'http-acceptance',status:'completed',elapsed_ms:42000},
        {name:'desktop-user-message',status:'timeout',elapsed_ms:60000},
      ],
      turns: [{index:1,submission_correlation:'http',submission_http_status:204,desktop_session_route_observed_at:42050,cdp_read_timeouts:2}],
    },
  ]);
  const report = JSON.parse(await readFile(path.join(folder, 'run.json'), 'utf8'));
  assert.equal(report.counts.preconditionUnmet, 1);
  assert.equal(report.counts.blocked, 1);
  assert.equal(report.counts.businessFailed, 1);
  assert.equal(report.counts.passed, 0);
  const markdown=await readFile(path.join(folder, '报告.md'), 'utf8');
  assert.match(markdown, /条件未触发 1 条/);
  assert.match(markdown, /SES-RELOAD-LIVE \| 当前窗口草稿检查 \| 超时 \| 10000/);
  assert.match(markdown, /SES-02 \| HTTP 204 受理（自点击） \| 已完成 \| 42000/);
  assert.match(markdown, /SES-02 \| 等待桌面路由与用户消息 \| 超时 \| 60000/);
  assert.match(markdown, /SES-02 \| 1 \| 204 \| 待核验 \| 待核验 \| 待核验 \| 已观察 \| 待核验 \| 待核验 \| 2/);
  assert.deepEqual(report.cases[1].desktopStages,[{name:'personal-draft-check',status:'timeout',elapsed_ms:10000}]);
});

test('严格通过与业务通过、前置受阻及提前取消分开统计',async t=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'mw-strict-report-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const rows=[
    {case_id:'PASS',status:'completed',started_at:1,grading:{business:'passed',evidence:'complete'}},
    {case_id:'PARTIAL',status:'completed',started_at:1,
      grading:{business:'passed',evidence:'partial',missing:['缺少响应 operationId']}},
    {case_id:'REVIEW',status:'completed',started_at:1,
      grading:{business:'passed',evidence:'complete',manualReview:[{status:'pending',label:'核对复盘'}]}},
    {case_id:'CDP',status:'blocked',started_at:1,
      error:{message:'调试探测超时',code:'CDP_CONNECT_TIMEOUT',connectionPhase:'renderer-probe'}},
    {case_id:'SKIP',status:'cancelled'},
    {case_id:'ENGINE',status:'timeout',started_at:1,grading:{business:'unverified',evidence:'partial',
      engineBusiness:'passed',engineChecks:[{label:'引擎证据',status:'passed'}]},
    turns:[{index:1,engine_receipt:'turns/01-engine.json',cdp_read_timeouts:3,
      desktop_reply_readback:{status:'timeout',reason:'readback-budget',budget_ms:60000}}]},
  ];
  await writeReport(folder,{runId:'strict',mode:'run',status:'cancelled'},rows);
  const report=JSON.parse(await readFile(path.join(folder,'run.json'),'utf8'));
  assert.equal(report.counts.passed,3);
  assert.equal(report.counts.flowCompleted,3);
  assert.equal(report.counts.verificationPassed,1);
  assert.equal(report.counts.verificationUnverified,5);
  assert.equal(report.counts.strictPassed,1);
  assert.equal(report.counts.cancelledBeforeStart,1);
  assert.equal(report.counts.enginePassed,1);
  assert.equal(report.counts.desktopReadbackIssues,1);
  assert.equal(report.cases[5].strictPassed,false);
  assert.equal(report.cases[1].reason,'缺少响应 operationId');
  assert.equal(report.cases[2].reason,'待人工复核');
  assert.equal(report.cases[3].connectionPhase,'renderer-probe');
  const markdown=await readFile(path.join(folder,'报告.md'),'utf8');
  assert.match(markdown,/流程完成 3 条。结果验收通过 1 条，失败 0 条，待核验 5 条。严格通过 1 条/);
  assert.match(markdown,/引擎独立通过 1 条/);
  assert.match(markdown,/cases\/ENGINE\/turns\/01-engine\.json/);
  assert.match(markdown,/ENGINE \| 1 \| 超时 \| 60000 ms \| 3 \| readback-budget/);
});
