import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { correlateTools, previewControl, readFilePreview } from '../src/recovery-file-desktop.mjs';

const directory = path.resolve('runs', 'isolated-session');
const inputFile = path.join(directory, 'inputs', 'attachment-fixture.txt');
const outputFile = path.join(directory, 'output', 'receipt.md');
const marker = 'FILE-QA-K9C48F2P';
const turn = { sessionId: 'ses_qa_file', messageID: 'msg_start' };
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
