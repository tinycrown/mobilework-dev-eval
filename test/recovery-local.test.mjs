import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreMemoryReceipt, scoreSseNamedCases, scoreSseProcess, scoreStopReceipt } from '../src/recovery-local.mjs';

test('Bun 1.3.14 needs both EOF cases, the reset, the correct source matrix and an intact suite',()=>{
  const src='test.each([{mode:"eof", lastStatus:"completed"},{mode:"socket-reset",lastStatus:"completed"},{mode:"eof",lastStatus:"pending"},])("$mode 后恢复服务端的最后一步 $lastStatus，补齐正文及审批", fn)';
  const scenarios=['eof','socket-reset'].map(m=>[m,[m+' 后恢复服务端的最后一步 completed，补齐正文及审批']]);
  const rows=['eof','socket-reset','eof'].map(m=>'(pass) '+m+' 后恢复服务端的最后一步 $lastStatus�补齐正文及审批 [105ms]');
  const check=(parts=rows,source=src,exitCode=0)=>{
    const stderr=['','scripts\\session-sync-http-reconnect.test.ts:',...parts,
      'scripts\\session-sync-orchestration.test.ts:', '(pass) extra',' 4 pass',' 0 fail','Ran 4 tests across 2 files.'].join('\n');
    return scoreSseNamedCases({stderr,stdout:'',exitCode},scenarios,source).map(r=>r.status);
  };
  const unknown=['unverified','unverified'];
  assert.deepEqual(check(),['passed','passed']);
  assert.deepEqual(check(rows.slice(0,2)),unknown);
  assert.deepEqual(check([...rows,rows[0]]),unknown);
  assert.deepEqual(check(rows,src.replace('pending','completed')),unknown);
  assert.deepEqual(check(rows,src,1),unknown);
  assert.deepEqual(check([rows[0],rows[1],rows[2].replace('pass','fail')]),['failed','unverified']);
  assert.deepEqual(check([rows[0],rows[1],'scripts/other.test.ts:',rows[2]]),unknown);
});

const stopChecks = {
  stoppedTextFrozen: true,
  nextTextPreserved: true,
  generationPreserved: true,
  phaseAndOutcomePreserved: true,
  nextRunCompletes: true,
};

test('a stopped-turn mutation fails the matching variant without treating missing variants as passed', () => {
  const receipt = { runId: 'fixture-run', results: [
    { id: 'SES-STOP-01', status: 'passed', checks: stopChecks },
    { id: 'SES-STOP-02', status: 'failed', checks: { ...stopChecks, stoppedTextFrozen: false } },
    { id: 'SES-STOP-03', status: 'blocked', error: 'fixture unavailable' },
    { id: 'SES-STOP-06', status: 'passed', checks: stopChecks },
  ] };
  const result = scoreStopReceipt(receipt, 'fixture-run');
  assert.deepEqual(result.map(row => row.status), ['passed', 'failed', 'unverified', 'unverified', 'unverified', 'unverified', 'unverified']);
  assert.equal(result[1].detail, '旧轮正文被改写');
  assert.equal(result[2].detail, 'fixture unavailable');
  assert.equal(scoreStopReceipt(receipt, 'other-run')[0].status, 'unverified');
});

test('strict memory acceptance measures first SDK request separately from the saved document', () => {
  const receipt = { acceptanceRequired: true, cases: [
    { id: 'MEM-REC-01-write-and-checkpoint', result: 'passed' },
    { id: 'MEM-REC-02-first-request-readback', result: 'passed', injectionAcceptance: 'not_met', observations: {
      requestCount: 1, positiveControl: true, memoryReads: [], presentMarkers: [], observedReadAndInjection: false,
    } },
  ] };
  assert.deepEqual(scoreMemoryReceipt(receipt, true).map(row => row.status), ['passed', 'failed']);
  const target = receipt.cases[1];
  target.injectionAcceptance = 'passed';
  target.observations.observedReadAndInjection = true;
  target.observations.presentMarkers.push('a');
  target.observations.memoryReads.push({ accountId: 'qa-a', revision: 'revision-a' });
  assert.deepEqual(scoreMemoryReceipt(receipt, true).map(row => row.status), ['passed', 'passed']);
  target.observations.positiveControl = false;
  assert.equal(scoreMemoryReceipt(receipt, true)[1].status, 'unverified');
});

test('account-isolation scoring covers close, reset, and stale write without requiring automatic injection', () => {
  const receipt = { acceptanceRequired: false, cases: [
    { id: 'MEM-REC-01-write-and-checkpoint', result: 'passed' },
    { id: 'MEM-REC-02-first-request-readback', result: 'passed', injectionAcceptance: 'not_met' },
    { id: 'MEM-REC-03-generation-switch', result: 'passed' },
    { id: 'MEM-REC-04-account-switch-and-reset', result: 'passed' },
    { id: 'MEM-REC-05-stale-curation-after-account-switch', result: 'failed', error: 'old write persisted' },
  ] };
  const result = scoreMemoryReceipt(receipt, false);
  assert.deepEqual(result.map(row => row.status), ['passed', 'passed', 'passed', 'failed']);
  assert.equal(result[3].detail, 'old write persisted');
});

test('an SSE suite requires loaded files and observed assertions', () => {
  const output = { exitCode: 0, stdout: '', stderr: '\n 71 pass\n 0 fail\nRan 71 tests across 2 files. [17.00s]\n' };
  assert.equal(scoreSseProcess(output, 'fixture', 2).status, 'passed');
  assert.equal(scoreSseProcess(output, 'fixture', 3).status, 'unverified');
  assert.equal(scoreSseProcess({ ...output, exitCode: 1, stderr: output.stderr.replace('0 fail', '1 fail') }, 'fixture', 2).status, 'failed');
  assert.equal(scoreSseProcess({ ...output, stderr: output.stderr.replace('0 fail', '2 skip\n 0 fail') }, 'fixture', 2).status, 'unverified');
});

test('named SSE receipts detect omitted and duplicate scenarios even when the aggregate suite passes', () => {
  const cases = [
    ['EOF', 'eof 后快照补齐正文'],
    ['TCP reset', 'socket-reset 后快照补齐正文'],
    ['terminal', '断流窗口同时丢掉完成帧'],
  ];
  const output = { exitCode: 0, stdout: '', stderr: '(pass) eof 后快照补齐正文 [1ms]\n(pass) unrelated [1ms]\n 2 pass\n 0 fail\nRan 2 tests across 2 files. [1s]\n' };
  assert.equal(scoreSseProcess(output, 'fixture', 2).status, 'passed');
  assert.deepEqual(scoreSseNamedCases(output, cases).map(row => row.status), ['passed', 'unverified', 'unverified']);
  output.stderr = '(pass) eof 后快照补齐正文 [1ms]\n(pass) eof 后快照补齐正文 [2ms]\n(fail) socket-reset 后快照补齐正文 [2ms]\n(pass) group > 断流窗口同时丢掉完成帧 [1ms]';
  assert.deepEqual(scoreSseNamedCases(output, cases).map(row => row.status), ['unverified', 'failed', 'passed']);
});

test('named SSE receipts support alias titles for both release and legacy reconnect suites', () => {
  const cases = [
    ['EOF', [
      'eof 后恢复服务端的最后一步 completed，补齐正文及审批',
      'eof 后快照补齐正文及丢失审批，批准事件可继续处理',
    ]],
    ['TCP reset', [
      'socket-reset 后恢复服务端的最后一步 completed，补齐正文及审批',
      'socket-reset 后快照补齐正文及丢失审批，批准事件可继续处理',
    ]],
  ];
  const releaseOutput = {
    exitCode: 0,
    stdout: '',
    stderr: [
      '(pass) eof 后恢复服务端的最后一步 completed，补齐正文及审批 [10ms]',
      '(pass) socket-reset 后恢复服务端的最后一步 completed，补齐正文及审批 [12ms]',
      '(pass) eof 后恢复服务端的最后一步 pending，补齐正文及审批 [8ms]',
    ].join('\n'),
  };
  assert.deepEqual(scoreSseNamedCases(releaseOutput, cases).map(row => row.status), ['passed', 'passed']);
  const legacyOutput = {
    exitCode: 0,
    stdout: '',
    stderr: [
      '(pass) eof 后快照补齐正文及丢失审批，批准事件可继续处理 [10ms]',
      '(fail) socket-reset 后快照补齐正文及丢失审批，批准事件可继续处理 [12ms]',
    ].join('\n'),
  };
  assert.deepEqual(scoreSseNamedCases(legacyOutput, cases).map(row => row.status), ['passed', 'failed']);
});
