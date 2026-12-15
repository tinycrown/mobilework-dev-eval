import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { readRecoveryTurn, runRecoveryDesktop } from '../src/recovery-desktop.mjs';
import { installRecoverySseProbe } from '../src/recovery-desktop-probe.mjs';
import { desktopTransitionGuard } from '../src/dev-observation.mjs';

const submittedId='msg_0123456789abABCDEFGHIJKLMN';
const submittedPart='prt_0123456789abABCDEFGHIJKLMN';
async function stagePromptIds(root) {
  const folder=path.join(root,'packages','types','src');
  await mkdir(folder,{recursive:true});
  await writeFile(path.join(folder,'prompt-request-id.mjs'),`export const withStablePromptIds=parts=>({
    messageID:'${submittedId}',parts:parts.map(part=>({...part,id:'${submittedPart}'}))
  });`);
}


const markerPart = (text) => ({ type: 'text', text });
function assistant(id, sessionID, parentID, finish, text = '') {
  return { info: { id, sessionID, role: 'assistant', parentID, finish, time: finish ? { completed: 1 } : {} },
    parts: [markerPart(text)] };
}

test('桌面恢复用例按原会话和父用户轮识别助手，跳过工具步与压缩摘要', () => {
  const snapshot = [
    assistant('another-session', 'ses_other', 'msg_original', 'stop'),
    assistant('later-round', 'ses_a', 'msg_later', 'stop'),
    assistant('tool-step', 'ses_a', 'msg_original', 'tool-calls'),
    assistant('partial', 'ses_a', 'msg_original', undefined, '123'),
  ];
  assert.deepEqual(readRecoveryTurn(snapshot, 'ses_a', 'msg_original'), { terminal: undefined, active: true, characters: 3 });
  const completed = assistant('assistant-original', 'ses_a', 'msg_original', 'stop', 'fixture marker');
  const summary = assistant('summary', 'ses_a', 'msg_original', 'stop');
  summary.info.summary = true;
  assert.equal(readRecoveryTurn([...snapshot, completed, summary], 'ses_a', 'msg_original').terminal, completed);
  const replacement=assistant('msg_replacement','ses_a','msg_original',undefined,'new active answer');
  assert.equal(readRecoveryTurn([...snapshot,completed,replacement,summary],'ses_a','msg_original').terminal,undefined);
});

test('SSE 注入只中断目标会话的真实回环流，并在放行后重连', { timeout: 8000 }, async () => {
  const scoped = '/workspace/ws_fixture/mobilecoder/event';
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url !== scoped) {
      response.end('other');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('data: {"test":"original bytes"}\n\n');
  });
  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const native = globalThis.fetch;
  globalThis.window = { fetch: native };
  globalThis.location = { href: origin + '/' };
  const continuation = new AbortController();
  try {
    assert.equal(installRecoverySseProbe(origin, 'ws_fixture', '__fixture'), true);
    const other = await window.fetch(origin + '/workspace/ws_other/mobilecoder/event');
    assert.equal(await other.text(), 'other');
    const response = await window.fetch(new Request(origin + scoped));
    const reader = response.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: {"test":"original bytes"}\n\n');
    const pending = reader.read();
    const probe = window.__fixture;
    assert.equal(probe.streams.length, 1);
    assert.ok(probe.cut(0)?.cutAt);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.ok(probe.streams[0].endedAt >= probe.streams[0].cutAt);
    const reconnect = window.fetch(origin + scoped, { signal: continuation.signal });
    await sleep(50);
    assert.equal(requests.filter(url => url === scoped).length, 1);
    assert.equal(probe.streams[1].openedAt, undefined);
    probe.release();
    const reconnected = await reconnect;
    const newReader = reconnected.body.getReader();
    assert.match(new TextDecoder().decode((await newReader.read()).value), /original bytes/);
    assert.equal(requests.filter(url => url === scoped).length, 2);
    assert.ok(probe.streams[1].handshakeAt >= probe.streams[0].gateReleasedAt);
  } finally {
    continuation.abort();
    window.__fixture?.restore();
    assert.equal(window.fetch, native);
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    if (originalLocation === undefined) delete globalThis.location; else globalThis.location = originalLocation;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('桌面刷新驱动要求服务端原助手记录和刷新后界面均通过', async t => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'mw-desktop-recovery-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const job = { case_id: 'SES-RELOAD-LIVE', run_id: 'sample-run', folder };
  const row = { turns: [] };
  const signal = AbortSignal.timeout(5000);
  const loc = { hash: '' };
  let records = [];
  let reloads = 0;
  let afterReads = 0;
  const client = {
    async send(method, params, options) {
      assert.equal(options.signal, signal);
      if (method === 'Page.reload') { reloads++; return {}; }
      assert.equal(method, 'Runtime.evaluate');
      if (reloads && params.expression.includes('messages: targets.map') && ++afterReads === 1) {
        throw Object.assign(Error('refresh view timeout'), { code: 'CDP_TIMEOUT' });
      }
      return { result: { value: runInNewContext(params.expression, {
        location: loc,
        document: {
          querySelector(selector) {
            if (selector.includes('workspace-section-header')) return {};
            return { querySelectorAll: selector => records.filter(item => item.info.role === 'assistant')
              .flatMap(item => selector==='[data-message-role="assistant"][data-message-id]' ? [item] : [item,item,item]).map(item => ({
              dataset: { messageId: item.info.id }, innerText: item.parts[0].text, getClientRects: () => [1],
            })) };
          },
        },
      }) } };
    },
  };
  async function run(_job, _row, { exercise, save }) {
    await exercise({
      job, row, save, signal, client, reloadWorkspace:()=>client.send('Page.reload',{},{signal}), network: [], ws: { id: 'ws_a', path: folder },
      async engineWrite(endpoint, data) {
        if (endpoint === '/session') return { id: 'ses_a', directory: folder };
        assert.equal(endpoint, '/session/ses_a/seed');
        assert.deepEqual(data.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant']);
        records = data.messages.map(({ role, text }, index) => {
          const info = { id: 'msg_' + index, role, sessionID: 'ses_a', time: { created: index + 1 } };
          if (role === 'assistant') Object.assign(info, { parentID: 'msg_' + (index - 1), time: { completed: index + 1 } });
          return { info, parts: [markerPart(text)] };
        });
        return records;
      },
      async readEngine(endpoint) {
        assert.equal(endpoint, '/session/ses_a/message');
        return records;
      },
    });
  }
  await runRecoveryDesktop(job, row, { getDesktop: async () => ({ run, targetInfo: {} }), signal, save: async () => {} });
  assert.equal(reloads, 1);
  assert.equal(afterReads, 2);
  assert.deepEqual(row.turns.map(turn => turn.assistant_message_id), ['msg_1', 'msg_3']);
  assert.deepEqual(row.special.checks.map(check => check.status), ['passed', 'passed', 'passed']);
  const result = JSON.parse(await readFile(path.join(folder, row.special.artifacts[0]), 'utf8'));
  assert.equal(result.evidence.fixture.transport, 'coder-seed');
  assert.deepEqual(result.evidence.before.messages.map(message => message.count), [1, 1]);
  assert.deepEqual(result.evidence.after.messages.map(message => message.count), [1, 1]);
  assert.equal(result.evidence.serviceSnapshotMatched, true);
});

test('桌面断流只重试流状态读取，放行或断流回执丢失时只清理本题探针', async t => {
  for (const phase of ['cut', 'release', 'case-timeout', 'campaign-cancelled', 'campaign-stops-in-cleanup']) {
    await t.test(phase, async t => {
      const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'mw-sse-cleanup-')));
      t.after(() => rm(folder, { recursive: true, force: true }));
      const job = { case_id: 'SES-SSE-LIVE', run_id: 'sse-fixture', folder };
      await stagePromptIds(folder);
      const row = { turns: [] };
      const campaign = new AbortController(), task = new AbortController();
      const signal = AbortSignal.any([campaign.signal, task.signal, AbortSignal.timeout(5000)]);
      const loc = { hash: '' };
      const store = {};
      const stream = { index: 0, handshakeAt: 1, chunks: 0 };
      const failed = phase === 'case-timeout'
        ? new DOMException('case timeout', 'TimeoutError')
        : Object.assign(Error('original ' + phase), { code: 'CDP_TIMEOUT' });
      let reads = 0, cuts = 0, releases = 0, removals = 0, restores = 0, aborts = 0, engineReads = 0;
      let records = [];
      const client = {
        async send(method, params, options) {
          assert.equal(options.signal, signal);
          if (method === 'Page.reload') return {};
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            const key = /"(__mwRecovery_[a-f0-9]+)"/.exec(params.source)?.[1];
            assert.ok(key);
            store[key] = {
              streams: [stream],
              cut(index) {
                assert.equal(index, 0);
                cuts++;
                stream.cutAt = stream.endedAt = Date.now();
                if (phase === 'campaign-cancelled') campaign.abort(failed);
                if (phase === 'case-timeout') task.abort(failed);
                if (phase !== 'release') throw failed;
                return stream;
              },
              release() { releases++; throw failed; },
              restore() { restores++; delete store[key]; },
            };
            return { identifier: 'owned-preload' };
          }
          assert.equal(method, 'Runtime.evaluate');
          if (params.expression.includes('?.streams') && ++reads === 1) {
            throw Object.assign(Error('stream list timed out'), { code: 'CDP_TIMEOUT' });
          }
          return { result: { value: runInNewContext(params.expression, {
            location: loc, window: store,
            document: { querySelector: selector => selector.includes('workspace-section-header') ? {} : null },
          }) } };
        },
      };
      const cleanupClient = {
        async send(method, params, { signal: cleanupSignal, timeoutMs }) {
          assert.notEqual(cleanupSignal, signal);
          assert.equal(cleanupSignal.aborted, false);
          assert.equal(timeoutMs, 1000);
          if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
            assert.deepEqual(params, { identifier: 'owned-preload' });
            removals++;
            if (phase === 'campaign-stops-in-cleanup') campaign.abort(Error('user stopped campaign'));
            throw Error('cleanup receipt lost');
          }
          assert.equal(method, 'Runtime.evaluate');
          return { result: { value: runInNewContext(params.expression, { window: store }) } };
        },
      };
      async function run(_job, _row, { exercise, save }) {
        await exercise({
          job, row, save, signal, campaignSignal: campaign.signal, client, cleanupClient,
          reloadWorkspace:()=>client.send('Page.reload',{},{signal}),
          ws: { id: 'ws_a', path: folder }, network: [],
          async engineWrite(endpoint, data, options) {
            if (endpoint === '/session') return { id: 'ses_a', directory: folder };
            if (endpoint === '/session/ses_a/abort') { aborts++; return true; }
            assert.equal(endpoint, '/session/ses_a/prompt_async');
            assert.equal(data.messageID,submittedId);
            assert.equal(options?.receipt,true);
            assert.equal(stream.chunks,0,'a healthy idle stream can accept the first prompt before emitting data');
            stream.chunks=1;
            records = [{ info: { id: submittedId, role: 'user', sessionID: 'ses_a' }, parts: data.parts }];
            return {status:204,workspaceId:'ws_a',sessionId:'ses_a',messageID:submittedId};
          },
          async readEngine(endpoint) {
            assert.equal(endpoint, '/session/ses_a/message');
            return [...records, assistant('fixture-assistant', 'ses_a', submittedId, undefined, 'x'.repeat(++engineReads))];
          },
        });
      }
      await assert.rejects(runRecoveryDesktop(job, row, { config:{clientRoot:folder}, signal, save: async () => {},
        getDesktop: async () => ({ run, targetInfo: { serverOrigin: 'http://127.0.0.1:9' } }),
      }), error => error === failed);
      assert.ok(reads >= 3);
      assert.equal(cuts, 1);
      assert.equal(releases, phase === 'release' ? 1 : 0);
      assert.equal(removals, Number(phase !== 'campaign-cancelled'));
      assert.equal(restores, Number(!campaign.signal.aborted));
      assert.equal(aborts, 0);
      const result = JSON.parse(await readFile(path.join(folder, row.special.artifacts[0]), 'utf8'));
      assert.equal(result.evidence.reason, failed.message);
      if (removals) assert.match(result.evidence.probeCleanupErrors[0].message, /cleanup receipt lost/);
    });
  }
});

test('恢复用例在发送前保存归属，只凭同轮信息记录受理和引擎终态',async t=>{
  for (const outcome of ['late-204','lost-204-engine-found','lost-204-unresolved','lost-204-terminal-found','socket-reset','foreign-204']) await t.test(outcome,async t=>{
    const folder=await realpath(await mkdtemp(path.join(tmpdir(),'mw-recovery-submit-')));
    t.after(()=>rm(folder,{recursive:true,force:true}));
    await stagePromptIds(folder);
    const job={case_id:'WS-ABA-LIVE',run_id:'recovery-submit-fixture',folder,timeout_s:60};
    const row={turns:[]},signal=AbortSignal.timeout(5000),location={hash:''};
    const op='op_'+'a'.repeat(64);
    const started=Date.now();
    t.mock.timers.enable({apis:['Date'],now:started});
    let sendCount=0,abortCount=0,records=[],priorSaved,savedBeforeSwitch,userReads=0;
    const writeTimeout=Object.assign(Error('POST was accepted before the response was lost'),{code:'WORKSPACE_REQUEST_TIMEOUT',name:'TimeoutError'});
    const client={async send(method,params){
      assert.equal(method,'Runtime.evaluate');
      if (params.expression.includes('const buttons = item?.querySelectorAll')){
        savedBeforeSwitch=JSON.parse(JSON.stringify(row.desktop_navigation_pending));
        throw Error('simulated failure while switching to B');
      }
      return {result:{value:runInNewContext(params.expression,{location,
        document:{querySelector:selector=>selector.includes('workspace-section-header')?{}:null}})}};
    }};
    async function engineWrite(route,data,options){
      if (route==='/session') return {id:'ses_a',directory:folder};
      if (route==='/session/ses_a/abort'){
        abortCount++;
        return true;
      }
      assert.equal(route,'/session/ses_a/prompt_async');
      sendCount++;
      assert.equal(options?.receipt,true);
      assert.ok(Number.isFinite(priorSaved.submitted_at));
      assert.equal(priorSaved.desktop_submit_state,'attempted');
      assert.equal(priorSaved.messageID,data.messageID);
      assert.deepEqual(priorSaved.submitted_part_ids,data.parts.map(part=>part.id));
      records=[
        {info:{id:data.messageID,role:'user',sessionID:'ses_a'},parts:data.parts},
        assistant('msg_assistant','ses_a',data.messageID,outcome==='lost-204-terminal-found'?'stop':undefined,'visible stream'),
      ];
      if (outcome.startsWith('lost-204')) throw writeTimeout;
      if (outcome==='socket-reset') throw new TypeError('socket closed',{cause:{code:'UND_ERR_SOCKET'}});
      await sleep(2);
      return {status:204,workspaceId:outcome==='foreign-204'?'ws_foreign':'ws_a',
        sessionId:'ses_a',messageID:data.messageID,operationId:op,operation_id_source:'response_header'};
    }
    const readEngine=async route=>{
      assert.equal(route,'/session/ses_a/message');
      if (outcome==='lost-204-unresolved') throw Error('original snapshot unavailable');
      const delayed=['late-204','lost-204-engine-found','socket-reset'].includes(outcome);
      if (delayed && ++userReads===1){
        t.mock.timers.setTime(started+35000);
        return [];
      }
      if (delayed && userReads===2)throw Object.assign(Error('late engine read'),{httpStatus:408});
      return records;
    };
    const save=async()=>{if(row.turns[0])priorSaved=JSON.parse(JSON.stringify(row.turns[0]));};
    const getDesktop=async()=>({targetInfo:{serverOrigin:'http://127.0.0.1:9'},
      run:async(_job,_row,{exercise})=>exercise({job,row,client,signal,save,engineWrite,readEngine,
        ws:{id:'ws_a',path:folder},peer:{id:'ws_b'},network:[]})});
    const terminal=outcome==='lost-204-terminal-found';
    await assert.rejects(runRecoveryDesktop(job,row,{config:{clientRoot:folder},getDesktop,signal,save}),
      outcome==='lost-204-unresolved'?/original snapshot unavailable/:
        outcome==='foreign-204'?/工作区服务回执与本题原消息不一致/:terminal?/故障动作前已结束/:/switching to B/);
    const turn=row.turns[0];
    assert.equal(sendCount,1);
    if (terminal){
      assert.equal(abortCount,0);
      assert.equal(turn.submission_receipt,undefined);
      assert.ok(Number.isFinite(turn.engine_terminal_verified_at));
      assert.equal(turn.engine_terminal_verified_assistant_id,'msg_assistant');
      assert.equal(desktopTransitionGuard(row.turns,row),null);
      return;
    }
    const shouldAbort=!['lost-204-unresolved','foreign-204'].includes(outcome);
    assert.equal(abortCount,Number(shouldAbort));
    assert.equal(turn.abortReceipt?.acknowledged,shouldAbort?true:undefined);
    assert.equal(turn.engine_terminal_verified_at,undefined);
    assert.equal(desktopTransitionGuard(row.turns,row).status,'unresolved');
    if(outcome==='late-204'){
      assert.equal(turn.submission_receipt.engineMessageObserved,true);
      assert.equal(turn.operationId,op);
      assert.equal(turn.submission_correlation,'http+engine');
    }else{
      assert.equal(turn.submission_receipt,undefined);
      assert.equal(turn.operationId,undefined);
      if(outcome==='foreign-204') assert.equal(turn.submission_receipt_mismatch,true);
    }
    if(outcome==='lost-204-unresolved'||outcome==='foreign-204'){
      assert.equal(turn.engine_user_message_verified_at,undefined);
      assert.equal(savedBeforeSwitch,undefined);
      assert.equal(row.desktop_navigation_pending,undefined);
    }else{
      assert.ok(turn.engine_user_message_verified_at>=started+35000);
      assert.equal(turn.engine_poll_timeouts,1);
      assert.deepEqual(savedBeforeSwitch,{route:'#/workspace/ws_a/session/ses_a',workspaceId:'ws_a',sessionId:'ses_a',messageID:submittedId});
    }
  });
});

test('工作区恢复核对原助手后独立记录校验值缺失',async t=>{
  const folder=await realpath(await mkdtemp(path.join(tmpdir(),'mw-recovery-marker-')));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  await stagePromptIds(folder);
  const job={case_id:'WS-ABA-LIVE',run_id:'recovery-marker-fixture',folder,timeout_s:60};
  const row={turns:[]},signal=AbortSignal.timeout(5000),location={hash:''};
  const routeA='#/workspace/ws_a/session/ses_a';
  const expectedAssistant='msg_original_answer';
  let records,reads=0,sends=0;
  const text='原轮正文没有校验值';
  const client={async send(method,params){
    assert.equal(method,'Runtime.evaluate');
    const answer={dataset:{messageId:expectedAssistant},innerText:text,getClientRects:()=>[{}]};
    const feedback={dataset:{messageId:expectedAssistant},innerText:'',getClientRects:()=>[{}]};
    const transcript={innerText:text,querySelectorAll:selector=>
      selector==='[data-message-role="assistant"][data-message-id]'?[answer]:[answer,feedback,feedback]};
    const document={
      getElementById:()=>null,
      querySelector(selector){
        if(selector.includes('workspace-section-header'))return {};
        if(selector.startsWith('[data-session-messages=')&&location.hash===routeA&&reads>=3)return transcript;
        return null;
      },
    };
    return {result:{value:runInNewContext(params.expression,{location,document})}};
  }};
  const engineWrite=async (endpoint,data)=>{
    if(endpoint==='/session')return {id:'ses_a',directory:folder};
    assert.equal(endpoint,'/session/ses_a/prompt_async');
    sends++;
    records=[{info:{role:'user',sessionID:'ses_a',id:submittedId},parts:data.parts}];
    return {status:204,workspaceId:'ws_a',sessionId:'ses_a',messageID:submittedId};
  };
  const readEngine=async endpoint=>{
    if(endpoint==='/session/ses_a')return {id:'ses_a'};
    assert.equal(endpoint,'/session/ses_a/message');
    const reply=assistant(expectedAssistant,'ses_a',submittedId,++reads>=3?'stop':undefined,text);
    if(reply.info.finish)reply.info.time.completed=Date.now();
    return [...records,reply];
  };
  const save=async()=>{};
  const getDesktop=async()=>({targetInfo:{serverOrigin:'http://127.0.0.1:9'},
    run:(_job,_row,{exercise})=>exercise({job,row,client,signal,save,engineWrite,readEngine,
      ws:{id:'ws_a',path:folder},peer:{id:'ws_b'},network:[]})});
  await runRecoveryDesktop(job,row,{config:{clientRoot:folder},getDesktop,signal,save});
  assert.equal(sends,1);
  assert.equal(location.hash,routeA);
  assert.equal(row.turns[0].status,'completed');
  assert.equal(row.turns[0].assistant_message_id,expectedAssistant);
  assert.equal(desktopTransitionGuard(row.turns,row),null);
  assert.equal(row.special.checks.find(check=>check.label==='返回 A 后显示原助手消息和校验值一次')?.status,'failed');
  const saved=JSON.parse(await readFile(path.join(folder,row.special.artifacts[0]),'utf8'));
  assert.equal(saved.evidence.authoritative.markerMatched,false);
  assert.equal(saved.evidence.returnView.assistantCount,1);
});

test('桌面前置条件受阻时仍保存证据且业务断言标为未核验', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'mw-desktop-blocked-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const row = { turns: [] };
  const job = { case_id: 'SES-SSE-LIVE', run_id: 'blocked', folder };
  const error = Object.assign(new Error('没有空闲桌面'), { blocked: true });
  await assert.rejects(runRecoveryDesktop(job, row, {
    getDesktop: async () => { throw error; }, signal: AbortSignal.timeout(5000), save: async () => {},
  }), error);
  assert.equal(row.special.checks[0].status, 'unverified');
  const result = JSON.parse(await readFile(path.join(folder, row.special.artifacts[0]), 'utf8'));
  assert.equal(result.evidence.reason, '没有空闲桌面');
});
