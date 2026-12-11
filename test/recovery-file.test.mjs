import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { completeRecoveredFileDesktop, correlateTools, fileDeliveryLabels, previewControl, readFilePreview, verifyDesktopDelivery } from '../src/recovery-file-desktop.mjs';

const directory = path.resolve('runs', 'isolated-session');
const inputFile = path.join(directory, 'inputs', 'attachment-fixture.txt');
const outputFile = path.join(directory, 'output', 'receipt.md');
const marker = 'FILE-QA-K9C48F2P';
const turn = { sessionId: 'ses_qa_file', messageID: 'msg_start' };

test('delivery evidence read timeout preserves the settled first turn for another round',async()=>{
  const observed={},settled={...turn,status:'completed'};
  const signal=new AbortController().signal;
  const special={missing:[],checks:fileDeliveryLabels.map(label=>({label,status:'unverified'}))};
  const failure=Object.assign(Error('first-turn delivery evidence read timed out'),{code:'WORKSPACE_REQUEST_TIMEOUT'});
  const reads=[];
  await verifyDesktopDelivery({job:{},row:{special},ws:{id:'ws_file'},signal,save:async()=>{},
    readEngine:async (route,scope)=>{assert.notEqual(scope,signal);reads.push(route);throw failure;}},observed,{},settled);
  assert.deepEqual(reads,['/session/ses_qa_file','/session/ses_qa_file/message']);
  assert.deepEqual(observed.first,{sessionId:turn.sessionId,userMessageId:turn.messageID});
  assert.equal(settled.status,'completed');
  assert.equal(observed.deliveryVerificationError.code,'WORKSPACE_REQUEST_TIMEOUT');
  assert.ok(special.checks.every(check=>check.status==='unverified'));
});

const fixture = { inputFile, outputFile, marker, directory };
const received = { info: { id: turn.messageID, sessionID: turn.sessionId, role: 'user' },
  parts: [{ type: 'text', text: '会话附件（/inbox/attachment-fixture.txt）' }] };
const tools = [
  { tool: 'read', callID: 'read-a', state: { status: 'completed', input: { filePath: 'inbox/attachment-fixture.txt' }, output: marker } },
  { tool: 'write', callID: 'write-a', state: { status: 'completed', input: { filePath: outputFile } } },
  { tool: 'result_file', callID: 'deliver-a', state: { status: 'completed', output: JSON.stringify({
    ok: true, files: [{ key: 'receipt-key', source: 'output/receipt.md' }],
  }) } },
];
const assistant = {
  info: { id: 'msg_result', sessionID: turn.sessionId, role: 'assistant', parentID: turn.messageID },
  parts: tools,
};

test('only assigns an attachment, read, write and result_file from the original session and user message', () => {
  assert.deepEqual(correlateTools([received, assistant], turn, fixture), {
    userHasAttachment: true, readCallId: 'read-a', writeCallId: 'write-a', deliveryCallId: 'deliver-a',
    deliveryOwner: 'msg_result', artifactKey: 'receipt-key',
  });
  const other = { info: { ...assistant.info, parentID: 'msg_other' }, parts: tools };
  const otherSession = { info: { ...assistant.info, sessionID: 'ses_other' }, parts: tools };
  assert.deepEqual(correlateTools([received, other, otherSession], turn, fixture), {
    userHasAttachment: true, readCallId: undefined, writeCallId: undefined, deliveryCallId: undefined,
    deliveryOwner: undefined, artifactKey: undefined,
  });
});

test('matching marker alone cannot substitute for the intended uploaded attachment or registered path', () => {
  const modifiedRead = { ...tools[0], state: { ...tools[0].state, input: { filePath: 'elsewhere/wrong.txt' } } };
  const modifiedWrite = { ...tools[1], state: { ...tools[1].state, input: { filePath: 'elsewhere/receipt.md' } } };
  const modifiedDelivery = { ...tools[2], state: { ...tools[2].state, output: JSON.stringify({
    ok: true, files: [{ key: 'wrong-key', source: 'elsewhere/receipt.md' }],
  }) } };
  const otherAssistant = { ...assistant, parts: [modifiedRead, modifiedWrite, modifiedDelivery] };
  const unverified = correlateTools([received, otherAssistant], turn, fixture);
  assert.equal(unverified.readCallId, undefined);
  assert.equal(unverified.writeCallId, undefined);
  assert.equal(unverified.deliveryCallId, undefined);
});

test('a file preview observation retries the same read without invoking download', async () => {
  const route = '#/workspace/ws_fixture/session/ses_qa_file';
  const { signal } = new AbortController();
  let reads = 0, downloadClicks = 0;
  const panel = { innerText: marker, querySelector: () => null,
    querySelectorAll: () => [{ click: () => downloadClicks++ }] };
  const tab = { parentElement: panel, getClientRects: () => [1], getAttribute: () => '关闭 receipt.md', closest: () => null };
  const context = { signal, client: {
    async send(method, params, options) {
      assert.equal(method, 'Runtime.evaluate');
      assert.equal(options.signal, signal);
      if (++reads === 1) throw Object.assign(Error('preview timed out'), { code: 'CDP_TIMEOUT' });
      return { result: { value: runInNewContext(params.expression, {
        location: { hash: route }, document: { querySelectorAll: () => [tab] },
      }) } };
    },
  } };
  const preview = await readFilePreview(context, route, marker);
  assert.equal(preview.markerMatched, true);
  assert.equal(preview.clicked, false);
  assert.equal(reads, 2);
  assert.equal(downloadClicks, 0);
});

test('only closes the preview of the owned output on the expected session route', () => {
  const route='#/workspace/ws_test/session/ses_qa_file';
  const clicked=[];
  const makeTab=(label,text)=>({parentElement:{innerText:text,querySelector:()=>null},getClientRects:()=>[{}],
    getAttribute:()=>label,closest:()=>null,click:()=>clicked.push(label)});
  const unrelated=makeTab('关闭 receipt.md','other case marker');
  const owned=makeTab('Close receipt.md',marker);
  const document={querySelectorAll:()=>[unrelated,owned]};
  const code=`(${previewControl.toString()})(${[route,'receipt.md',marker,'close'].map(value=>JSON.stringify(value)).join(',')})`;
  assert.equal(runInNewContext(code,{document,location:{hash:'#/foreign'}}),null);
  assert.equal(runInNewContext(code,{document,location:{hash:route}}).closed,true);
  assert.deepEqual(clicked,['Close receipt.md']);
});


test('finds the owned artifact menu target only when it receives the pointer', () => {
  const route = '#/workspace/ws_test/session/ses_qa_file';
  const sibling = { innerText: '打开所在文件夹', getClientRects: () => [{}] };
  const save = { innerText: '另存为', getClientRects: () => [{}],
    getAttribute: () => null, hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 100, top: 60, width: 80, height: 30 }),
    contains: node => node === save };
  const menu = { getClientRects: () => [{}], querySelectorAll: () => [sibling, save] };
  const tab = { parentElement: { innerText: marker, querySelector: () => null },
    getClientRects: () => [{}], getAttribute: () => '关闭 receipt.md', closest: () => null };
  const document = {
    querySelectorAll: selector => selector.startsWith('button') ? [tab] : [menu],
    elementFromPoint: () => save,
  };
  const code = `(${previewControl.toString()})(${[route, 'receipt.md', marker, 'save-from-menu'].map(value => JSON.stringify(value)).join(',')})`;
  const target = runInNewContext(code, { document, location: { hash: route } });
  assert.equal(target.source, 'artifact-menu');
  assert.equal(target.x, 140);
  assert.equal(target.y, 75);
  document.elementFromPoint = () => sibling;
  assert.equal(runInNewContext(code, { document, location: { hash: route } }), null);
});


async function recoveredFileFixture(t, caseId, downloadStatus = 'passed') {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'mw-late-file-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const workspace = path.join(folder, 'workspace');
  const input_dir = path.join(workspace, 'inputs');
  const receiptPath = path.join(folder, 'desktop-file-recovery.json');
  const marker = 'FILE-QA-DEADBEEF';
  const input = marker + '\n';
  const raw = {
    caseId, runId: 'recovery-run',
    input: { filename: 'attachment-fixture.txt', sha256: createHash('sha256').update(input).digest('hex') },
    first: { sessionId: 'ses_fixture', userMessageId: 'msg_start' },
    preview: { markerMatched: true },
    download: { finishedAt: 120, sha256: 'saved-hash' },
    checks: fileDeliveryLabels.map((label, i) => ({ label,
      status: i === 4 ? 'unverified' : i === 3 ? downloadStatus : 'passed' })),
    error: { message: '引擎已结束，桌面正文读回达到独立时限', blocked: false },
  };
  await mkdir(input_dir, { recursive: true });
  await writeFile(path.join(input_dir, 'attachment-fixture.txt'), input);
  await writeFile(receiptPath, JSON.stringify(raw));
  const turns = [
    { index: 1, sessionId: 'ses_fixture', messageID: 'msg_start', status: 'completed' },
    { index: 2, sessionId: 'ses_fixture', messageID: 'msg_next', assistant_message_id: 'msg_reply', status: 'completed',
      submit_request_id: 'req_next', desktop_submit_state: 'settled', started_at: 130, text: marker, visible_text: marker,
      engine_receipt: 'turns/02-engine.json',
      desktop_reply_readback: { status: 'confirmed', assistant_id: 'msg_reply', late_confirmed: true } },
  ];
  const row = {
    case_id: caseId, run_id: raw.runId, workspaceId: 'ws_fixture', turns,
    flow_recovery: { status: 'completed', turnIndex: 2, confirmed_at: 240,
      evidence: { workspaceId: 'ws_fixture', sessionId: 'ses_fixture', messageID: 'msg_next',
        assistant_id: 'msg_reply', request_id: 'req_next', http_status: 204, finish: 'stop' } },
    special: { checks: structuredClone(raw.checks), artifacts: ['desktop-file-recovery.json'] },
  };
  return { job: { case_id: caseId, run_id: raw.runId, folder, workspace, input_dir }, row, raw,
    file: () => readFile(receiptPath, 'utf8').then(JSON.parse) };
}

test('recovers only the exact late file continuation without replacing the original delivery evidence', async t => {
  for (const [caseId, downloadStatus] of [['FILE-DESKTOP-E2E', 'passed'], ['FLOW-SESSION-E2E', 'failed']]) {
    await t.test(caseId, async t => {
      const { job, row, raw, file } = await recoveredFileFixture(t, caseId, downloadStatus);
      assert.equal(await completeRecoveredFileDesktop(job, row), true);
      const saved = await file();
      assert.deepEqual(saved.preview, raw.preview);
      assert.deepEqual(saved.download, raw.download);
      assert.deepEqual(saved.error, raw.error);
      assert.deepEqual(saved.checks.slice(0, 4), raw.checks.slice(0, 4));
      assert.deepEqual(saved.followUp, {
        sessionId: 'ses_fixture', userMessageId: 'msg_next', assistantId: 'msg_reply',
        markerMatched: true, startedAfterDownload: true, lateConfirmedAt: 240,
      });
      assert.equal(saved.checks[4].status, downloadStatus === 'passed' ? 'passed' : 'unverified');
      assert.deepEqual(row.special.checks[4], saved.checks[4]);
      assert.ok(row.special.artifacts.includes('turns/02-engine.json'));
    });
  }
});

test('does not promote a late file continuation with a foreign request or a changed uploaded fixture', async t => {
  const { job, row, raw, file } = await recoveredFileFixture(t, 'FILE-DESKTOP-E2E');
  row.flow_recovery.evidence.request_id = 'req_other';
  assert.equal(await completeRecoveredFileDesktop(job, row), false);
  assert.deepEqual(await file(), raw);
  row.flow_recovery.evidence.request_id = 'req_next';
  await writeFile(path.join(job.input_dir, 'attachment-fixture.txt'), 'FILE-QA-BAD0ABCD\n');
  assert.equal(await completeRecoveredFileDesktop(job, row), false);
  assert.deepEqual(await file(), raw);
  assert.equal(row.special.checks[4].status, 'unverified');
});
