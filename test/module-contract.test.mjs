import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chains } from '../src/chain-contracts.mjs';
import { evaluateContractGroup, moduleContractCases, readProductTests, sessionPromptReceiptChecks } from '../src/module-contract.mjs';

const group = {
  workspace: 'apps/server',
  files: [{
    location: 'src/sample.test.ts',
    checks: [{ id: 'MATCH', label: '验证必测动作', productTestTitle: '行为完整' }],
  }],
};
const receipt = (stderr, exitCode = 0) => ({ stderr, stdout: '', exitCode });
const stdout = (...lines) => lines.join('\n');
const header = 'C:\\project\\apps\\server\\src\\sample.test.ts:';
const summary = ' 1 pass\n 0 fail\nRan 1 test across 1 file. [14.00ms]';

test('八个模块都有独立用例和不重复的检查点标识', () => {
  assert.deepEqual(moduleContractCases.map(c => c.expected.oracle.module),
    ['WS', 'SES', 'MODEL', 'AGENT', 'HITL', 'FILE', 'MEM', 'TELEMETRY']);
  const all = moduleContractCases.flatMap(c => c.expected.oracle.checks);
  assert.equal(new Set(all).size, all.length);
  assert.ok(moduleContractCases.every(c => c.transport === 'local' && c.expected.oracle.checks.length >= 3));
});

test('会话链路只引用真实工作区回执的两个指定断言', () => {
  const chain = chains.find(item => item.id === 'session-send');
  const checkpoint = chain.checkpoints.find(item => item.id === 'submission-contract');
  assert.equal(chain.version, '1.2.0');
  assert.deepEqual(checkpoint.checks['MOD-SES-CONTRACT'], sessionPromptReceiptChecks.map(item => item.label));
  const file = 'src/server-request-lifecycle.e2e.test.ts';
  const scoped = { workspace: 'apps/server', namedChecksOnly: true, files: [{ location: file, checks: sessionPromptReceiptChecks }] };
  const passLines = sessionPromptReceiptChecks.map(({productTestTitle}) => '(pass) ' + productTestTitle);
  const passed = receipt(stdout(file + ':', ...passLines, '2 pass\n0 fail\n18 filtered out\nRan 2 tests across 1 file. [10ms]'));
  assert.deepEqual(evaluateContractGroup(passed, scoped).checks.map(item => item.status), ['passed', 'passed', 'passed']);
  const missing = receipt(stdout(file + ':', passLines[0], summary));
  assert.deepEqual(evaluateContractGroup(missing, scoped).checks.map(item => item.status), ['passed', 'unverified', 'unverified']);
});

test('同文件中的唯一具名必测项及完整汇总才能全部通过', () => {
  const evidence = receipt(stdout(header, '(pass) 套件 > 行为完整 [1.00ms]', summary));
  const { checks } = evaluateContractGroup(evidence, group);
  assert.deepEqual(checks.map(c => c.status), ['passed', 'passed']);
  assert.equal(readProductTests(evidence.stderr).files.get('c:/project/apps/server/src/sample.test.ts')[0].name,
    '套件 > 行为完整');
});

test('其他文件或相似标题的通过只满足汇总，未验证必测检查点', () => {
  for (const evidence of [
    receipt(stdout(header, '(pass) 套件 > 行为完整的正例 [0.01ms]', summary)),
    receipt(stdout('src/other.test.ts:', '(pass) 行为完整', summary)),
    receipt(stdout(header, '(skip) 行为完整', '0 pass\n0 fail\n1 skip\nRan 1 test across 1 file. [14ms]')),
  ]) {
    const { checks } = evaluateContractGroup(evidence, group);
    assert.equal(checks[0].status, 'unverified');
  }
});

test('缺少汇总、文件、重复结果或执行异常都不能产生通过的模块', () => {
  const examples = [
    receipt(stdout(header, '(pass) 行为完整')),
    receipt(stdout(header, '(pass) 行为完整', '(pass) 套件 > 行为完整', '2 pass\n0 fail\nRan 2 tests across 1 file. [10ms]')),
    receipt(stdout(header, '(pass) 行为完整', summary), 2),
    receipt(stdout('src/other.test.ts:', '(pass) 行为完整', summary)),
  ];
  for (const evidence of examples) assert.ok(evaluateContractGroup(evidence, group).checks.some(c => c.status !== 'passed'));
});

test('产品断言业务失败留在原检查点，并与环境未执行区分', () => {
  const evidence = receipt(stdout(header, '(fail) 套件 > 行为完整 [1.00ms]', '0 pass\n1 fail\nRan 1 test across 1 file. [14.00ms]'), 1);
  assert.deepEqual(evaluateContractGroup(evidence, group).checks.map(c => c.status), ['failed', 'failed']);
  assert.deepEqual(evaluateContractGroup(receipt('', null), group).checks.map(c => c.status), ['unverified', 'unverified']);
});

test('Bun 失败摘要重述不把实际失败变成具名收据歧义', () => {
  const evidence = receipt(stdout(header, '(fail) 行为完整 [1.00ms]', '',
    '1 test failed:', '(fail) 行为完整 [1.00ms]', '0 pass\n1 fail\nRan 1 test across 1 file. [14.00ms]'), 1);
  assert.deepEqual(evaluateContractGroup(evidence, group).checks.map(c => c.status), ['failed', 'failed']);
});

test('Electron 侧从 Node 具名收据读取，缺失全局测试汇总保持待核验', () => {
  const entry = JSON.stringify({ kind: 'test', file: 'C:\\project\\apps\\server\\src\\sample.test.ts', name: '行为完整', status: 'pass' });
  const result = JSON.stringify({ kind: 'summary', counts: { passed: 1, failed: 0 } });
  const make = (...lines) => ({ runtime: 'node', stderr: '', stdout: stdout(...lines), exitCode: 0 });
  assert.deepEqual(evaluateContractGroup(make(entry, result), group).checks.map(c => c.status), ['passed', 'passed']);
  assert.equal(evaluateContractGroup(make(entry), group).checks[1].status, 'unverified');
});
