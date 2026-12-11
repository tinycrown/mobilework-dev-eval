import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertLoopbackFlow, desktopChainLabels as labels, fullChainCases, projectDesktopChecks, updateDesktopEvidenceChecks } from '../src/full-chain.mjs';
import { fileDeliveryLabels } from '../src/recovery-file-desktop.mjs';
import { submissionReceiptLabel } from '../src/submission-receipt.mjs';

const firstOperationId = 'op_' + '1'.repeat(64);
const nextOperationId = 'op_' + '2'.repeat(64);

test('loopback completion follows both same-session terminal turns, independently of verification', () => {
  const sessionId = 'ses_fixture';
  const first = { index: 1, sessionId, messageID: 'msg_user', assistant_message_id: 'msg_result',
    promptAccepted: true, status: 'completed', submitted_at: 10, ended_at: 20 };
  const next = { ...first, index: 2, messageID: 'msg_followup', assistant_message_id: 'msg_answer',
    submitted_at: 22, ended_at: 30 };
  const report = { workspaceId: 'ws_fixture', sessionId, flowStatus: 'completed', finishedAt: 32, turns: [first, next],
    checks: [{ status: 'failed' }, { status: 'unverified' }] };
  assert.doesNotThrow(() => assertLoopbackFlow(report));
  assert.doesNotThrow(() => assertLoopbackFlow({ ...report, flowStatus: undefined }));
  for (const turns of [[], [first], [first, { ...next, status: 'running' }],
    [first, { ...next, sessionId: 'ses_other' }], [first, { ...next, messageID: first.messageID }]]) {
    assert.throws(() => assertLoopbackFlow({ ...report, turns }), /两个独立终态/);
  }
  assert.throws(() => assertLoopbackFlow({ ...report, flowStatus: 'timeout', turns: [first], error: '续问超时' }),
    { name: 'TimeoutError', message: '续问超时' });
  assert.throws(() => assertLoopbackFlow({ ...report, flowStatus: 'blocked', infrastructure: '启动失败' }),
    { blocked: true, message: '启动失败' });
});

const fixture = () => {
  const traceId = '08c66fffa96d742e40849b7577982fbd';
  const row = {
    workspaceId: 'ws_fixture',
    turns: [{ index: 1, sessionId: 'ses_fixture', messageID: 'msg_user',
      assistant_message_id: 'msg_result', submitted_at: 50, engine_user_message_observed_at: 65 },
    { index: 2, sessionId: 'ses_fixture', messageID: 'msg_followup',
      submitted_at: 110, engine_user_message_observed_at: 125 }],
    workspace_network: [{ workspaceId: 'ws_fixture', sessionId: 'ses_fixture', messageID: 'msg_user',
      request_id: 'fixture-request', operationId: firstOperationId, operation_id_source: 'response_header',
      traceparent: '00-' + traceId + '-62ddabc9cd127894-01',
      started_at: 60, method: 'POST', path: '/workspace/ws_fixture/mobilecoder/session/ses_fixture/prompt_async', http_status: 204 },
    { workspaceId: 'ws_fixture', sessionId: 'ses_fixture', messageID: 'msg_followup',
      request_id: 'fixture-followup', operationId: nextOperationId, operation_id_source: 'response_header',
      started_at: 115, method: 'POST', path: '/workspace/ws_fixture/mobilecoder/session/ses_fixture/prompt_async', http_status: 204 }],
    special: { checks: fileDeliveryLabels.map(label => ({ label, status: 'passed' })) },
  };
  const milestones = [
    { stage: 'workspace-ready', workspaceId: 'ws_fixture' },
    { stage: 'attachments-staged', workspaceId: 'ws_fixture', files: ['attachment-fixture.txt'] },
    { stage: 'user-message-observed', workspaceId: 'ws_fixture', index: 1, sessionId: 'ses_fixture', messageId: 'msg_user' },
  ];
  const engineReceipt = {
    sessionId: 'ses_fixture', messageID: 'msg_user',
    messages: [
      { id: 'msg_user', role: 'user', sessionId: 'ses_fixture' },
      { id: 'msg_result', role: 'assistant', parentID: 'msg_user', sessionId: 'ses_fixture',
        provider: 'fixture', model: 'fixture', finish: 'stop', time: { completed: 90 }, traceId },
    ],
  };
  return { row, milestones, engineReceipt };
};

test('full-session entry points have independent desktop and loopback scopes and stable assertions', () => {
  assert.deepEqual(fullChainCases.map(item => [item.case_id, item.transport]), [
    ['FLOW-SESSION-E2E', 'desktop'], ['FLOW-SESSION-LOOPBACK', 'local'],
  ]);
  const report = projectDesktopChecks(fixture());
  assert.deepEqual(report.checks.map(item => item.label), labels);
  assert.equal(report.firstUnmet, null);
  assert.equal(report.correlation.linkedAssistantId, 'msg_result');
});

test('full-session desktop reports the earliest failed checkpoint after actual input and send action', () => {
  const sample = fixture();
  sample.milestones[2] = { stage: 'send-clicked', workspaceId: 'ws_fixture', index: 1 };
  sample.row.turns[0] = { submitted_at: 20 };
  sample.row.special.checks = fileDeliveryLabels.map((label, i) => ({ label, status: i === 0 ? 'failed' : 'unverified' }));
  const observed = projectDesktopChecks({ ...sample, error: Error('本轮用户消息与路由未关联，等待超时') });
  assert.deepEqual(observed.checks.map(item => item.status), ['passed','passed','failed',...Array(labels.length-3).fill('unverified')]);
  assert.equal(observed.firstUnmet, labels[2]);
});

test('full-session desktop cannot borrow HTTP, model completion or trace evidence from another turn', () => {
  const sample = fixture();
  sample.row.workspace_network[0].messageID = 'msg_other';
  const result = projectDesktopChecks(sample);
  assert.equal(result.checks.at(-1).status, 'unverified');
  assert.equal(result.correlation, null);
  sample.row.workspace_network[0].messageID = 'msg_user';
  sample.engineReceipt.messages[1].parentID = 'msg_other';
  const other = projectDesktopChecks(sample);
  assert.equal(other.checks[4].status, 'unverified');
  assert.equal(other.firstUnmet, labels[4]);
});

test('a follow-up submit failure preserves the separate desktop download diagnosis', () => {
  const sample=fixture();
  sample.row.turns[0].status='completed';
  sample.row.turns[1].status='failed';
  sample.row.special.checks[3]={label:fileDeliveryLabels[3],status:'unverified',detail:'保存窗口探针不可用'};
  sample.row.special.checks[4]={label:fileDeliveryLabels[4],status:'unverified'};
  const result=projectDesktopChecks({...sample,error:Error('发送按钮已变化')});
  assert.equal(result.checks.find(item=>item.label===fileDeliveryLabels[3]).detail,'保存窗口探针不可用');
  assert.equal(result.checks.find(item=>item.label===fileDeliveryLabels[4]).status,'failed');
  assert.equal(result.checks.find(item=>item.label===fileDeliveryLabels[4]).detail,'发送按钮已变化');
});

test('matching caller and engine IDs alone cannot substitute for a shared trace ID', () => {
  const sample = fixture();
  const observed = sample.engineReceipt.messages[1];
  observed.traceId = '18c66fffa96d742e40849b7577982fbd';
  observed.modelCallId = 'local-looking-model-id';
  const result = projectDesktopChecks(sample);
  assert.equal(result.correlation.engineModelIds.length, 1);
  assert.equal(result.correlation.operationId, firstOperationId);
  assert.equal(result.correlation.linkedAssistantId, undefined);
  assert.equal(result.checks.find(item => item.label === submissionReceiptLabel).status, 'passed');
  assert.equal(result.checks.at(-1).status, 'unverified');
});

test('desktop operation evidence requires two distinct product response IDs bound to persisted rounds', () => {
  const sample = fixture();
  const status = () => projectDesktopChecks(sample).checks.find(item => item.label === submissionReceiptLabel).status;
  assert.equal(status(), 'passed');
  sample.row.workspace_network[1].operation_id_source = 'request_header';
  assert.equal(status(), 'unverified');
  assert.deepEqual(projectDesktopChecks(sample).submissionReceipts.map(receipt => receipt.operationId), [firstOperationId]);
  sample.row.workspace_network[1].operation_id_source = 'response_header';
  sample.row.workspace_network[1].operationId = firstOperationId;
  assert.equal(status(), 'unverified');
  sample.row.workspace_network[1].operationId = nextOperationId;
  delete sample.row.turns[1].engine_user_message_observed_at;
  assert.equal(status(), 'unverified');
});

test('exact dual registries can prove a trace while the product operation receipt is missing',()=>{
  const sample=fixture();
  const request=sample.row.workspace_network[0];
  delete request.traceparent;
  delete request.operationId;
  const traceId=sample.engineReceipt.messages[1].traceId;
  sample.row.turns[0].trace_evidence={
    source:'backend-registries',requestId:request.request_id,traceId,
    records:[{source:'engine-trace-registry.ndjson'},{source:'model-trace-registry.ndjson',modelCallId:'model_fixture'}],
  };
  const result=projectDesktopChecks(sample);
  assert.equal(result.correlation.backendTraceId,traceId);
  assert.equal(result.checks.at(-1).status,'passed');
  assert.equal(result.checks.find(item=>item.label===submissionReceiptLabel).status,'unverified');
  sample.row.turns[0].trace_evidence.requestId='foreign';
  assert.equal(projectDesktopChecks(sample).checks.at(-1).status,'unverified');
});


test('reprojects the recovered final turn while retaining the original full-chain failure and checkpoints', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'mw-late-full-chain-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { row, milestones, engineReceipt } = fixture();
  row.status = 'completed';
  row.turns[0].engine_receipt = 'turns/01-engine.json';
  row.flow_recovery = { status: 'completed', turnIndex: 2, confirmed_at: 240 };
  row.special.checks[3] = { label: fileDeliveryLabels[3], status: 'failed', detail: '保存窗口不可用' };
  row.special.checks[4] = { label: fileDeliveryLabels[4], status: 'unverified', detail: '已观察到续问，但之前的下载尚未通过' };
  const job = { folder, case_id: 'FLOW-SESSION-E2E', run_id: 'recovery-run' };
  const reportPath = path.join(folder, 'full-chain.json');
  const failure = { name: 'TimeoutError', message: '原桌面正文读回超时' };
  await mkdir(path.join(folder, 'turns'));
  await writeFile(path.join(folder, row.turns[0].engine_receipt), JSON.stringify(engineReceipt));
  await writeFile(reportPath, JSON.stringify({
    runId: job.run_id, workspaceId: row.workspaceId, milestones, failure, firstUnmet: fileDeliveryLabels[3],
  }));
  await updateDesktopEvidenceChecks(job, row);
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.deepEqual(report.failure, failure);
  assert.deepEqual(report.milestones, milestones);
  assert.deepEqual(report.lateFinalReply, { turnIndex: 2, confirmedAt: 240, previousFirstUnmet: fileDeliveryLabels[3] });
  assert.equal(report.checks.find(check => check.label === fileDeliveryLabels[3]).status, 'failed');
  assert.equal(report.checks.find(check => check.label === fileDeliveryLabels[4]).status, 'unverified');
});
