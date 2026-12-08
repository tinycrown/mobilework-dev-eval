import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { runCampaign } from '../src/campaign.mjs';
import { chains as manifestChains, modules as manifestModules } from '../src/chain-contracts.mjs';
import { builtinCases as allBuiltinCases } from '../src/builtin-catalog.mjs';
import { hasSpecialDriver } from '../src/special-cases.mjs';
import { desktopChainLabels, loopbackChainLabels } from '../src/full-chain.mjs';
import { compareValidation, makeValidationPlan, summarizeValidation } from '../src/validation.mjs';

const modules = [
  { id: 'ws', title: '工作区', chains: ['readiness'] },
];
const chains = [
  { id: 'readiness', version: '1.0.0', title: '租约', checkpoints: [
    { id: 'accept', title: '服务已受理', caseIds: ['LOCAL'], scope: 'local' },
    { id: 'snapshot', title: '快照读回', caseIds: ['DESKTOP'], checks: { DESKTOP: ['实际快照'] }, scope: 'desktop' },
    { id: 'ui', title: '界面已恢复', caseIds: ['DESKTOP'], checks: { DESKTOP: ['原助手可见'] }, scope: 'desktop' },
    { id: 'trace', title: '附加追踪', caseIds: ['DESKTOP'], checks: { DESKTOP: ['附加日志'] }, required: false },
  ] },
];
const builtinCases = [{ case_id: 'LOCAL', transport: 'local' }, { case_id: 'DESKTOP', transport: 'desktop' }];
const setup = overrides => makeValidationPlan({ modules, chains, builtinCases, moduleIds: ['ws'], ...overrides });
const localPass = { case_id: 'LOCAL', status: 'completed', grading: { business: 'passed', evidence: 'complete' } };
const desktop = (uiStatus, evidence = 'partial') => ({
  case_id: 'DESKTOP', status: uiStatus === 'passed' ? 'completed' : 'failed',
  grading: { business: uiStatus === 'passed' ? 'passed' : 'failed', evidence, checks: [
    { label: '实际快照', status: 'passed' }, { label: '原助手可见', status: uiStatus, detail: '按原 ID 查询' },
  ] },
});

test('只执行本地时，链路保留必须执行的桌面检查点', () => {
  const plan = setup({ localOnly: true });
  assert.deepEqual(plan.caseIds, ['LOCAL']);
  assert.deepEqual(plan.deferred, ['DESKTOP']);
  const outcome = summarizeValidation(plan, [localPass]);
  assert.equal(outcome.status, 'not-run');
  assert.equal(outcome.scopeStatus, 'passed');
  assert.equal(outcome.flowStatus, 'not-run');
  assert.equal(outcome.scopeFlowStatus, 'completed');
  assert.equal(outcome.chains[0].firstUnmet.id, 'snapshot');
  assert.equal(outcome.chains[0].scopeStatus, 'passed');
  assert.equal(outcome.chains[0].scopeRequired, 1);
  assert.equal(outcome.modules[0].scopeStatus, 'passed');
  assert.equal(outcome.modules[0].scopeFlowStatus, 'completed');
  assert.equal(summarizeValidation(plan, []).scopeStatus, 'not-run');
  assert.equal(summarizeValidation(plan, [{...localPass,status:'timeout'}]).scopeStatus,'timeout');
});

test('链路可以核对同一个失败用例中已通过的前置检查点', () => {
  const outcome = summarizeValidation(setup(), [localPass, desktop('failed')]);
  assert.equal(outcome.chains[0].checkpoints[1].status, 'passed');
  assert.equal(outcome.chains[0].firstUnmet.id, 'ui');
  assert.equal(outcome.modules[0].status, 'failed');
  assert.equal(outcome.chains[0].passed, 2);
  const missing = summarizeValidation(setup(), [localPass, desktop('passed', 'missing')]);
  assert.equal(missing.chains[0].firstUnmet.id, 'snapshot');
  assert.equal(missing.chains[0].status, 'unverified');
  assert.equal(summarizeValidation(setup(), [localPass, desktop('passed')]).status, 'passed');
});

test('模块与链路分别汇总执行结果和检查点验收', () => {
  const outcome = summarizeValidation(setup(), [localPass, {...desktop('failed'),status:'completed'}]);
  assert.equal(outcome.scopeFlowStatus, 'completed');
  assert.equal(outcome.modules[0].flowStatus, 'completed');
  assert.equal(outcome.modules[0].status, 'failed');
  assert.equal(outcome.chains[0].firstUnmet.id, 'ui');
  assert.equal(outcome.chains[0].firstIncompleteCase, null);
});

test('缺少具名断言及重复断言不能通过检查点，环境受阻与条件未触发保留', () => {
  const ambiguous = desktop('passed');
  ambiguous.grading.checks.push({ label: '实际快照', status: 'passed' });
  assert.equal(summarizeValidation(setup(), [localPass, ambiguous]).chains[0].firstUnmet.status, 'unverified');
  for (const status of ['blocked', 'precondition-unmet', 'timeout']) {
    assert.equal(summarizeValidation(setup(), [localPass, { ...ambiguous, status }]).chains[0].firstUnmet.status, status);
  }
});

test('对照限定同一用例、链路版本和运行范围，输出检查点变化与同条件耗时', () => {
  const plan = setup();
  const caseRow = { case_id: 'LOCAL', business: 'passed', evidence: 'complete' };
  const common = { mode: 'run', platform: 'win32-x64', selected: plan.caseIds };
  const baseline = { ...common, runId: 'baseline', validation: summarizeValidation(plan, [localPass, desktop('failed')]),
    cases: [{ ...caseRow, elapsedMs: 12 }] };
  const current = { ...common, runId: 'current', validation: summarizeValidation(plan, [localPass, desktop('passed')]),
    cases: [{ ...caseRow, elapsedMs: 9 }] };
  const diff = compareValidation(current, baseline);
  assert.equal(diff.comparable, true);
  assert.deepEqual(diff.transitions, [{ chain: 'readiness', checkpoint: 'ui', from: 'failed', to: 'passed' }]);
  assert.equal(diff.timings[0].deltaMs, -3);
  assert.equal(compareValidation({ ...current, dataset_sha256: 'different' }, baseline).comparable, false);
  assert.equal(compareValidation({ ...current, selected: ['LOCAL', 'OTHER'] }, baseline).comparable, false);
  assert.equal(compareValidation(current, { ...baseline, mode: 'plan' }).comparable, false);
});

test('阶段对照使用同用例同回合的同来源实测收据，保留流程通过但评分失败的样本', () => {
  const plan=setup();
  const validation=summarizeValidation(plan,[localPass,desktop('passed')]);
  const build=(runId,bundle,ms,source='cdp-response')=>({runId,mode:'run',platform:'win32-x64',selected:plan.caseIds,
    validation,target:{rendererBundle:bundle},cases:[{case_id:'DESKTOP',status:'completed',business:'failed',elapsedMs:ms*3}],
    flowMetrics:{cases:[{caseId:'DESKTOP',turns:[{index:1,channel:'desktop',stages:{
      submitToAccepted:{status:'measured',source,durationMs:ms},
      engineTerminalToDesktopReadback:{status:'failed',source:'desktop-readback',durationMs:12},
    }}]}]}});
  const baseline=build('before','compiled',20);
  const result=compareValidation(build('after','compiled',12),baseline);
  assert.deepEqual(result.flowTimings,[{caseId:'DESKTOP',beforeMs:60,afterMs:36,deltaMs:-24}]);
  assert.deepEqual(result.stageTimings,[{caseId:'DESKTOP',turn:1,stage:'submitToAccepted',source:'cdp-response',beforeMs:20,afterMs:12,deltaMs:-8}]);
  assert.equal(compareValidation(build('after','vite-dev',12),baseline).stageTimings.length,0);
  assert.equal(compareValidation(build('after','compiled',12,'fixture'),baseline).stageTimings.length,0);
});

test('所有模块和链路已接入真实规划入口，模块只选择其登记链路', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mw-chain-plan-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  assert.equal(manifestModules.length, 8);
  assert.equal(manifestChains.filter(chain => chain.id === 'full-session').length, 1);
  for (const item of allBuiltinCases) assert.ok(hasSpecialDriver(item.case_id), item.case_id);
  const plan = makeValidationPlan({ modules: manifestModules, chains: manifestChains, builtinCases: allBuiltinCases, moduleIds: ['ws'], localOnly: true });
  assert.ok(plan.caseIds.includes('MOD-WS-CONTRACT'));
  assert.ok(plan.deferred.includes('WS-ABA-LIVE'));
  assert.ok(!plan.caseIds.includes('FLOW-SESSION-E2E'));
  const run = await runCampaign({
    clientRoot: temp, datasetRoot: path.join(temp, 'missing'), outputDir: path.join(temp, 'runs'),
    cdpUrl: 'http://127.0.0.1:9777', caseIds: plan.caseIds, validationPlan: plan,
  }, { mode: 'plan', log: () => {}, connect: () => assert.fail('规划不应该连接桌面') });
  assert.equal(run.exitCode, 0);
  const report = JSON.parse(await readFile(path.join(run.dir, 'run.json'), 'utf8'));
  assert.equal(report.validation.modules[0].id, 'ws');
  assert.equal(report.validation.chains[0].status, 'planned');
  assert.ok(report.validation.chains.every(chain => chain.optimization.length > 0));
  assert.match(await readFile(path.join(run.dir, '报告.md'), 'utf8'), /模块与链路验收/);
});

test('两条完整会话链固定了驱动的检查点和执行顺序', () => {
  for (const [id, caseId, labels] of [
    ['full-session', 'FLOW-SESSION-E2E', desktopChainLabels],
    ['full-session-loopback', 'FLOW-SESSION-LOOPBACK', loopbackChainLabels],
  ]) {
    const chain = manifestChains.find(item => item.id === id);
    assert.deepEqual(chain.checkpoints.flatMap(point => point.checks[caseId]), labels);
  }
});
