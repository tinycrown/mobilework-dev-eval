import {revealWorkspaceAction} from './desktop-controls.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { evaluate, evaluateReadOnly, isCdpUnavailable } from './lib-cdp.mjs';
import { observeDirectUser, sessionPlacement, submitDirectPrompt } from './special-interaction.mjs';
import { isEngineObservationTimeout, readEngineForPoll } from './dev-observation.mjs';
import { errorDetail, saveJson } from './storage.mjs';
import { installRecoverySseProbe } from './recovery-desktop-probe.mjs';

const artifact = 'recovery-desktop.json';
const titleFor = (job) => 'QA Recovery ' + job.run_id.slice(0, 12);
const routeFor = (id, sessionId) => '#/workspace/' + encodeURIComponent(id) + '/session' +
  (sessionId ? '/' + encodeURIComponent(sessionId) : '');
const sessionPath = (id) => '/session/' + encodeURIComponent(id);
const model = { providerID: 'mw-auto', modelID: 'auto' };
const body = (message) => (message.parts ?? []).filter(part => part.type === 'text' && !part.synthetic && !part.ignored)
  .map(part => part.text ?? '').join('');
const hash = (text) => createHash('sha256').update(text).digest('hex');

const expression = (fn, args) => '(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(',') + ')';

function page({ client, signal, timeoutMs }, fn, ...args) {
  return evaluate(client, expression(fn, args), { signal, timeoutMs });
}

function readPage({ client, signal }, fn, ...args) {
  return evaluateReadOnly(client, expression(fn, args), { signal });
}

function precondition(message) {
  return Object.assign(new Error(message), { status: 'precondition-unmet' });
}

class ObservationTimeout extends Error {
  name = 'TimeoutError';
}

async function wait(context, milliseconds, description, predicate) {
  const until = Date.now() + milliseconds;
  do {
    context.signal.throwIfAborted();
    const result = await predicate();
    if (result) return result;
    await sleep(250, undefined, { signal: context.signal });
  } while (Date.now() < until);
  throw new ObservationTimeout(description);
}

async function requireObserved(context, milliseconds, description, predicate) {
  try { return await wait(context, milliseconds, description, predicate); }
  catch (error) { if (error instanceof ObservationTimeout) throw precondition(description); throw error; }
}

export function readRecoveryTurn(messages, sessionId, parentId) {
  const assistants = messages.filter(({ info }) =>
    info?.role === 'assistant' && info.sessionID === sessionId && info.parentID === parentId && !info.summary);
  const latest=assistants.at(-1);
  const info=latest?.info;
  const terminal=info?.id && Number.isFinite(info.time?.completed) &&
    (info.error || (info.finish && !['tool-calls','unknown'].includes(info.finish))) ? latest : undefined;
  return {
    terminal,
    active: assistants.some(({ info }) => !info.time?.completed),
    characters: assistants.reduce((total, assistant) => total + body(assistant).length, 0),
  };
}

async function readTurn(context, turn) {
  const observation=await readEngineForPoll(context.readEngine,sessionPath(turn.sessionId)+'/message',
    context.signal,turn,context.save);
  if(!observation)return {active:false,characters:0};
  const {data:messages}=observation;
  if (!Array.isArray(messages)) throw Error('恢复用例的引擎消息记录格式无效');
  const wasVerified=turn.engine_user_message_verified_at;
  if (!observeDirectUser(messages,turn)) return {active:false,characters:0};
  const state=readRecoveryTurn(messages,turn.sessionId,turn.messageID);
  const terminalId=state.terminal?.info.id;
  const terminalChanged=Boolean(terminalId&&turn.engine_terminal_verified_assistant_id!==terminalId);
  if (terminalChanged){
    turn.engine_terminal_verified_at=Date.now();
    turn.engine_terminal_verified_assistant_id=terminalId;
    turn.assistant_message_id=terminalId;
    turn.desktop_submit_state='settled';
  }
  if (!wasVerified||terminalChanged) await context.save();
  return state;
}

function observeView(context, route, assistantId, marker) {
  return readPage(context, (expectedRoute, expectedId, expectedMarker) => {
    const transcript = document.querySelector('[data-session-messages="true"]:not([aria-hidden="true"])');
    const messages = [...(transcript?.querySelectorAll('[data-message-role="assistant"][data-message-id]') ?? [])]
      .filter(node => node.getClientRects().length);
    const matching = expectedId ? messages.filter(node => node.dataset.messageId === expectedId) : [];
    const text = matching.map(node => node.innerText).join('');
    return {
      routeMatches: location.hash.split('?')[0] === expectedRoute,
      workbench: !!document.querySelector('[data-testid="workspace-section-header"]'),
      transcript: !!transcript,
      assistantCount: matching.length,
      hasText: !!text.trim(),
      marked: !!expectedMarker && text.includes(expectedMarker),
      markerInTranscript: !!expectedMarker && !!transcript?.innerText.includes(expectedMarker),
    };
  }, route, assistantId ?? null, marker ?? null);
}

async function navigate(context, route) {
  await page(context, (target) => { location.hash = target; }, route);
  return wait(context, 15000, '目标工作区路由和工作台未就绪', async () => {
    const view = await observeView(context, route);
    return view.routeMatches && view.workbench ? view : null;
  });
}

async function clickWorkspaceNewTask(context, workspaceId, route) {
  const click=()=>page(context, (id, expected) => {
    if(location.hash.split('?')[0]!==expected)throw Error('恢复专项已离开原会话');
    const item = document.getElementById(id);
    if(!item?.closest('[data-testid="workspace-scroll"]'))return false;
    const buttons = item?.querySelectorAll('[data-workspace-row-header] [data-workspace-actions] > button[data-slot="tooltip-trigger"]:not([aria-haspopup])');
    if (buttons?.length !== 1) return false;
    const button = buttons[0];
    if (!button || button.disabled || !button.getClientRects().length) return false;
    button.click();
    return true;
  }, workspaceId,route);
  const first=await click();
  if(first!==false)return first;
  return await revealWorkspaceAction(context.client,context.signal,route,workspaceId) && click();
}

function clickOriginalSession(context, workspaceId, sessionId) {
  return page(context, (id, expected) => {
    const item = document.getElementById(id);
    const session = document.getElementById(expected);
    const entry = session && item?.contains(session) ? session.querySelector('[data-sidebar="menu-sub-button"][data-depth="0"]') : null;
    if (!entry?.getClientRects().length || entry.disabled || entry.getAttribute('aria-disabled') === 'true') return false;
    entry.click();
    return true;
  }, workspaceId, sessionId);
}

async function openOriginalFromSidebar(context, sessionId) {
  if (await clickOriginalSession(context, context.ws.id, sessionId)) return true;
  const present = await page(context, (id) => {
    const wrapper = document.getElementById(id);
    const header = wrapper?.querySelector('[data-workspace-row-header]');
    if (!header) return false;
    header.querySelector(':scope > button[aria-expanded="false"]')?.click();
    return true;
  }, context.ws.id);
  if (!present) return false;
  try {
    return await wait(context, 4000, '隔离工作区侧栏暂未列出原会话',
      () => clickOriginalSession(context, context.ws.id, sessionId));
  } catch (error) {
    if (error instanceof ObservationTimeout) return false;
    throw error;
  }
}

async function waitView(context, evidence, key, route, assistant, marker) {
  return wait(context, context.job.timeout_s*1000, '桌面未恢复唯一原助手消息及校验值', async () => {
    let view;
    try { view = await observeView(context, route, assistant, marker); }
    catch (error) {
      if (context.signal.aborted || (error.code!=='CDP_TIMEOUT' && !/context.*destroyed|execution context/i.test(error.message))) throw error;
      return null;
    }
    evidence[key] = { ...view, observedAt: Date.now() };
    return view.routeMatches && view.assistantCount === 1 && view.hasText && (!marker || view.marked) ? view : null;
  });
}

async function createSession(context) {
  const created = await context.engineWrite('/session', { title: titleFor(context.job), permissionMode: 'normal' });
  const placement = await sessionPlacement(created, context.ws.path);
  if (!placement.matched) throw precondition('新测试会话未绑定到本次隔离工作区');
  return created.id;
}

async function beginTurn(context, sessionId) {
  const marker='QA-'+randomUUID().replaceAll('-','').slice(0,12);
  const prompt='不调用工具。写24条编号的植物园参观建议，每条至少25个字，最后单独输出校验值 '+marker+'。';
  const turn=await submitDirectPrompt(context,sessionId,prompt,{agent:'build',permissionMode:'normal'});
  if (turn.submission_correlation==='ambiguous-http') throw Error('工作区服务回执与本题原消息不一致，未执行恢复动作');
  await wait(context,context.job.timeout_s*1000,'引擎未持久化本轮原用户消息',async()=>{
    await readTurn(context,turn);
    return turn.engine_user_message_verified_at;
  });
  return {turn,marker};
}

async function waitActive(context, turn, eligible = () => true) {
  return requireObserved(context, 25000, '在时限内未观察到满足故障注入条件的原轮在途窗口', async () => {
    const state = await readTurn(context, turn);
    if (state.terminal) throw precondition('引擎在故障动作前已结束，本轮前置条件未触发');
    return state.active && await eligible() && state;
  });
}

async function waitFinish(context, turn, marker) {
  const answer = await wait(context, context.job.timeout_s*1000, '未取得原轮助手终态', async () => (await readTurn(context, turn)).terminal);
  const failed=!!answer.info.error||answer.info.finish==='error';
  Object.assign(turn,{status:failed?'failed':'completed',ended_at:Date.now(),
    assistant_message_id:answer.info.id,finish:answer.info.finish});
  if(failed)turn.reason='原轮助手返回引擎错误';
  await context.save();
  if(failed)throw Error(turn.reason);
  return {id:answer.info.id,completedAt:answer.info.time.completed,textHash:hash(body(answer)),
    finish:answer.info.finish,markerMatched:body(answer).includes(marker)};
}

function checkRestoredReply(context,state,label,key,route,answer,marker) {
  return state.step(label,
    () => waitView(context,state.evidence,key,route,answer.id,answer.markerMatched?marker:null),
    view => answer.finish==='stop' && answer.markerMatched && view.marked);
}

function browserSnapshotReceipts(context, sessionId, since) {
  const escaped = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const paths = new RegExp('/(?:sessions/' + escaped + '/(?:snapshot|messages)|mobilecoder/session/' + escaped + '/message)$');
  return context.network.filter(entry => entry.workspaceId === context.ws.id && entry.started_at >= since &&
    entry.method === 'GET' && entry.http_status >= 200 && entry.http_status < 300 && paths.test(entry.path))
    .map(({ request_id, path, http_status, operationId }) => ({ request_id, path, http_status, operationId }));
}

async function testSwitch(context, state) {
  if (!context.peer || context.peer.id === context.ws.id) throw precondition('缺少独立工作区 B');
  const sid = await createSession(context);
  const a = routeFor(context.ws.id, sid);
  const b = routeFor(context.peer.id);
  state.evidence.before = await navigate(context, a);
  const { turn, marker } = await beginTurn(context, sid);
  await state.step('在 A 观察到同一用户轮仍在执行', () => waitActive(context, turn));
  const switchAt=Date.now();
  context.row.desktop_navigation_pending={route:a,workspaceId:context.ws.id,sessionId:sid,messageID:turn.messageID};
  await context.save();
  state.evidence.openBFromSidebar = await clickWorkspaceNewTask(context, context.peer.id,a);
  if (state.evidence.openBFromSidebar) {
    state.evidence.enterB = await wait(context, 15000, 'B 的侧栏动作未进入目标工作区', async () => {
      const view = await observeView(context, b);
      return view.routeMatches && view.workbench && view;
    });
  } else state.evidence.enterB = await navigate(context, b);
  const enteredAt = Date.now();
  state.evidence.enteredBAt = enteredAt;
  let answer;
  await state.step('原轮在 B 可见期间结束且 B 未显示 A 的消息', async () => {
    answer = await waitFinish(context, turn, marker);
    state.evidence.authoritative = answer;
    if (answer.completedAt < enteredAt) throw precondition('A 在 B 工作台就绪前已结束，未触发后台完成');
    const bView = await observeView(context, b, answer.id, marker);
    state.evidence.isolation = bView;
    if (!bView.routeMatches || bView.assistantCount || bView.markerInTranscript) throw new Error('B 未保持独立视图');
  });
  const returnAt = Date.now();
  state.evidence.returnedAt = returnAt;
  state.evidence.openAFromSidebar = await openOriginalFromSidebar(context, sid);
  if (!state.evidence.openAFromSidebar) await navigate(context, a);
  await checkRestoredReply(context,state,'返回 A 后显示原助手消息和校验值一次','returnView',a,answer,marker);
  delete context.row.desktop_navigation_pending;
  await context.save();
  state.evidence.operations = context.network.filter(entry => entry.started_at >= switchAt && entry.request_id &&
    [context.ws.id,context.peer.id].includes(entry.workspaceId) && entry.http_status >= 200 && entry.http_status < 300 &&
    /\/(?:sessions|activate)$/.test(entry.path)).map(({ workspaceId, request_id, operationId, path, http_status }) =>
    ({ workspaceId, request_id, operationId, path, http_status }));
  const sidebarBound = state.evidence.openAFromSidebar && state.evidence.openBFromSidebar &&
    state.evidence.enterB.routeMatches && state.evidence.returnView?.routeMatches;
  state.check('侧栏双向交互与目标工作区路由一致', sidebarBound ? 'passed' : 'unverified',
    sidebarBound ? undefined : '已记录目标路由及原助手，缺少完整侧栏动作证据');
}

async function testReload(context, state) {
  const sid = await createSession(context);
  const route = routeFor(context.ws.id, sid);
  const fixtures = [1, 2].map((index) => ({
    prompt: 'QA 刷新会话第 ' + index + ' 轮',
    marker: 'QA-RELOAD-' + randomUUID().replaceAll('-', '').slice(0, 12),
  }));
  const proof = [];
  await state.step('在真实服务内预置两对已完成消息并读回原 ID', async () => {
    let created;
    try {
      created = await context.engineWrite(sessionPath(sid) + '/seed', {
        agent: 'build', model, messages: fixtures.flatMap(({ prompt, marker }) => [
          { role: 'user', text: prompt }, { role: 'assistant', text: marker },
        ]),
      });
    } catch (error) {
      if (error.httpStatus === 404) throw precondition('本版 Coder 未提供测试会话消息预置接口');
      throw error;
    }
    if (!Array.isArray(created) || created.length !== 4) throw new Error('预置接口未返回两对消息');
    for (const [i, { prompt, marker }] of fixtures.entries()) {
      const user = created[i * 2];
      const assistant = created[i * 2 + 1];
      if (!user?.info?.id || !assistant?.info?.id || user.info.sessionID !== sid || assistant.info.sessionID !== sid ||
        user.info.role !== 'user' || assistant.info.role !== 'assistant' || assistant.info.parentID !== user.info.id ||
        !assistant.info.time?.completed || body(user) !== prompt || body(assistant) !== marker) {
        throw new Error('真实预置回执中的用户与助手消息关联不符');
      }
      proof.push({ userId: user.info.id, assistantId: assistant.info.id, marker });
      context.row.turns.push({ index: i + 1, sessionId: sid, messageID: user.info.id, prompt,
        assistant_message_id: assistant.info.id, transport: 'coder-seed', status: 'completed' });
    }
    if (new Set(proof.flatMap(({ userId, assistantId }) => [userId, assistantId])).size !== 4) {
      throw new Error('预置会话的两对消息必须具有四个独立标识');
    }
    if (!await readSeed()) throw new Error('持久化读取未匹配两对原消息');
    state.evidence.fixture = { transport: 'coder-seed', sessionId: sid,
      messages: proof.map(({ userId, assistantId, marker }) => ({ userId, assistantId, textHash: hash(marker) })) };
  });
  await navigate(context, route);
  await wait(context,22000,'刷新前尚未显示两条原助手消息，未刷新页面',async()=>{
    state.evidence.before=await observeSeed();
    return state.evidence.before.routeMatches && state.evidence.before.messages.every(item=>item.count===1 && item.marked);
  });
  const startedAt = Date.now();
  state.evidence.recovery = await context.reloadWorkspace(route,sid);
  state.evidence.reloadAt = context.row.reload_readiness?.reloadAt ?? startedAt;
  await state.step('刷新后工作区服务保留两条原助手正文', async () => {
    if (!await readSeed()) throw new Error('刷新前后的权威记录不一致');
    state.evidence.serviceSnapshotMatched = true;
  });
  try {
    await state.step('页面刷新后两条原助手消息各显示一次', () => wait(context, 22000,
      '桌面刷新后未恢复两条原助手消息与校验值', async () => {
        let view;
        try { view = await observeSeed(); }
        catch (error) {
          if (context.signal.aborted || !/context.*destroyed|execution context/i.test(error.message)) throw error;
          return null;
        }
        state.evidence.after = { ...view, observedAt: Date.now() };
        return view.routeMatches && view.messages.every(message => message.count === 1 && message.marked);
      }));
  } finally {
    state.evidence.rendererBrowserSnapshotReads = browserSnapshotReceipts(context, sid, state.evidence.reloadAt);
    state.evidence.requestScope = '仅记录浏览器 CDP 可见请求。独立服务读取可核对正文，不代表观察到桌面 IPC 或界面已读。';
  }

  async function readSeed() {
    const messages = await context.readEngine(sessionPath(sid) + '/message');
    return proof.every(({ userId, assistantId, marker }) => {
      const users = messages.filter(({ info }) => info.sessionID === sid && info.id === userId && info.role === 'user');
      const answers = messages.filter(({ info }) => info.sessionID === sid && info.id === assistantId &&
        info.parentID === userId && info.role === 'assistant' && info.time?.completed);
      return users.length === 1 && answers.length === 1 && body(answers[0]) === marker;
    });
  }

  function observeSeed() {
    return readPage(context, (expected, targets) => {
      const transcript = document.querySelector('[data-session-messages="true"]:not([aria-hidden="true"])');
      const visible = [...(transcript?.querySelectorAll('[data-message-role="assistant"][data-message-id]') ?? [])]
        .filter(node => node.getClientRects().length);
      return { routeMatches: location.hash.split('?')[0] === expected, transcript: !!transcript, messages: targets.map(target => {
        const matches = visible.filter(node => node.dataset.messageId === target.assistantId);
        return { id: target.assistantId, count: matches.length, marked: matches.some(node => node.innerText.includes(target.marker)) };
      }) };
    }, route, proof);
  }
}

async function removeSseProbe(context, preload, probeKey, evidence) {
  const { campaignSignal, signal: caseSignal, cleanupClient } = context;
  if (!preload || campaignSignal?.aborted || (caseSignal.aborted && (!campaignSignal || !cleanupClient))) return;
  const signal = AbortSignal.any([campaignSignal ?? caseSignal, AbortSignal.timeout(3000)]);
  const client = cleanupClient ?? context.client;
  const timeoutMs = 1000;
  const errors = [];
  try {
    await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: preload }, { signal, timeoutMs });
  } catch (error) { errors.push(errorDetail(error)); }
  if (!signal.aborted) {
    try { await page({ client, signal, timeoutMs }, key => window[key]?.restore(), probeKey); }
    catch (error) { errors.push(errorDetail(error)); }
  }
  if (errors.length) evidence.probeCleanupErrors = errors;
}

async function testSse(context, state, origin) {
  const sid = await createSession(context);
  const route = routeFor(context.ws.id, sid);
  const probeKey = '__mwRecovery_' + randomUUID().replaceAll('-', '');
  let preload;
  const readProbe = () => readPage(context, (expected, key) =>
    location.hash.split('?')[0] === expected ? window[key]?.streams : null, route, probeKey);

  try {
    await navigate(context, route);
    const source = '(' + installRecoverySseProbe.toString() + ')(' + [origin, context.ws.id, probeKey].map(value => JSON.stringify(value)).join(',') + ')';
    preload = (await context.client.send('Page.addScriptToEvaluateOnNewDocument', { source }, { signal: context.signal })).identifier;
    state.evidence.recovery = await context.reloadWorkspace(route,sid);
    state.evidence.initialHandshake = await requireObserved(context, 23000,
      '未观察到本测试工作区 SSE 握手，未执行断流', async () =>
        (await readProbe())?.findLast(entry => entry.handshakeAt && !entry.endedAt));
    const { turn, marker } = await beginTurn(context, sid);
    let live;
    const before = await state.step('断流前原轮处于在途状态', () => waitActive(context, turn, async () => {
      live = (await readProbe())?.findLast(entry => entry.handshakeAt && entry.chunks > 0 && !entry.endedAt);
      return Boolean(live);
    }));
    state.evidence.initialStream = live;
    state.check('观察到本测试工作区消费真实 SSE 数据', 'passed');
    const cut = await page(context, (expected, key, index) =>
      location.hash.split('?')[0] === expected ? window[key]?.cut(index) : null, route, probeKey, live.index);
    if (!cut) throw precondition('定向断流时目标连接已切换');
    state.evidence.cut = cut;
    let missed;
    state.evidence.terminated = await state.step('定向关闭的是实际已建立的 SSE 流', () => wait(context, 4500,
      '未观察到被中断流的浏览器读取终止', async () =>
        (await readProbe())?.find(entry => entry.index === cut.index && entry.endedAt >= cut.cutAt)));
    try {
      missed = await wait(context, 4600, '断流窗口未观察到引擎仍更新原轮', async () => {
        const after = await readTurn(context, turn);
        return (after.characters > before.characters || !!after.terminal) && { ...after, observedAt: Date.now() };
      });
    } catch (error) { if (!(error instanceof ObservationTimeout)) throw error; }
    const interrupted = (await readProbe())?.[cut.index];
    const missedWhileHeld = !!missed && (!interrupted?.gateReleasedAt || missed.observedAt <= interrupted.gateReleasedAt);
    state.evidence.offlineProgress = { observed: missedWhileHeld, before: before.characters, after: missed?.characters,
      terminal: !!missed?.terminal, observedAt: missed?.observedAt };
    state.check('SSE 中断窗口确有原轮更新', missedWhileHeld ? 'passed' : 'unverified',
      '回环断流专项补充覆盖固定事件丢失，不替代本次真实桌面观测。');
    const released = await page(context, (expected, key) => {
      const probe = location.hash.split('?')[0] === expected && window[key];
      if (!probe) return false;
      probe.release();
      return true;
    }, route, probeKey);
    if (!released) throw precondition('原页面探针或目标路由已变化，未主动放行');
    const reconnected = await state.step('观察到断流后的有效新 SSE 握手和数据', () => wait(context, 24000,
      '断流后未观察到同一工作区新 SSE 连接与数据', async () =>
        (await readProbe())?.find(entry => entry.index > cut.index && entry.handshakeAt > cut.cutAt && entry.chunks > 0)));
    state.evidence.reconnect = { ...reconnected, milliseconds: reconnected.handshakeAt - cut.cutAt };
    const answer = await waitFinish(context, turn, marker);
    state.evidence.authoritative = answer;
    try {
      await checkRestoredReply(context,state,'重连后界面恢复同一助手消息且只显示一次','recoveredView',route,answer,marker);
    } finally {
      state.evidence.snapshotReads = browserSnapshotReceipts(context, sid, cut.cutAt);
    }
    state.check('浏览器观察到中断后的原会话正文或快照补读', state.evidence.snapshotReads.length ? 'passed' : 'unverified',
      'CDP 未看到补读时，不能确认界面通过补读还是重连事件恢复。');
  } finally {
    await removeSseProbe(context, preload, probeKey, state.evidence);
  }
}

const desktopCases = {
  'WS-ABA-LIVE': testSwitch,
  'SES-RELOAD-LIVE': testReload,
  'SES-SSE-LIVE': testSse,
};

export async function runRecoveryDesktop(job, row, { config, getDesktop, signal, save }) {
  const exercise = desktopCases[job.case_id];
  if (!exercise) throw new Error('未知桌面恢复用例 ' + job.case_id);
  const special = row.special = {
    scope: '真实开发桌面、独立工作区、工作区服务原轮回执及 CDP 界面检查。服务端提交使用本机鉴权，浏览器网络证据限本题工作区。',
    checks: [], artifacts: [artifact], missing: [],
  };
  const evidence = { caseId: job.case_id, runId: job.run_id, startedAt: Date.now() };
  function check(label, status, detail) {
    special.checks.push({ label, status, ...(detail ? { detail } : {}) });
  }
  async function checkpoint() {
    await saveJson(path.join(job.folder, artifact), { evidence, checks: special.checks });
    await save();
  }
  async function step(label, operation, verify) {
    try {
      const result = await operation();
      const accepted=!verify||verify(result);
      check(label,accepted?'passed':'failed',accepted?undefined:'确认原助手消息，完成原因或校验值不符合要求');
      await checkpoint();
      return result;
    } catch (error) {
      check(label, error.status === 'precondition-unmet' || error.blocked || signal.aborted || error.name === 'TimeoutError' || isCdpUnavailable(error) ? 'unverified' : 'failed',
        errorDetail(error).message);
      await checkpoint();
      throw error;
    }
  }

  try {
    const desktop = await getDesktop();
    await desktop.run(job, row, { signal, save, exercise: async (context) => {
      evidence.workspaceId = context.ws.id;
      evidence.peerWorkspaceId = context.peer?.id;
      try {
        await exercise({...context,clientRoot:config?.clientRoot}, { evidence, check, step }, desktop.targetInfo.serverOrigin);
      } catch (error) {
        const running=row.turns.at(-1);
        // Stop only a persisted test turn after a failed deliberate navigation or interruption.
        // Readback loss and deadline expiry leave the original turn to read-only reconciliation.
        if (running?.status==='running'&&running.engine_user_message_verified_at&&
          running.submission_correlation!=='ambiguous-http'&&!running.engine_terminal_verified_at&&
          (row.desktop_navigation_pending||evidence.cut)&&!context.signal.aborted&&
          !(context.campaignSignal??signal).aborted&&!isCdpUnavailable(error)&&
          !isEngineObservationTimeout(error)&&error.name!=='TimeoutError'){
          running.abortAttemptedAt=Date.now();
          try {
            const response=await context.engineWrite(sessionPath(running.sessionId)+'/abort',{});
            running.abortReceipt={acknowledged:response===true||response===null,at:Date.now()};
          } catch (abortError) {
            evidence.cleanupWarning=errorDetail(abortError).message;
            running.abortReceipt={acknowledged:false,at:Date.now(),reason:evidence.cleanupWarning};
          }
          if (!context.signal.aborted&&running.submitted_part_ids?.length){
            const scope=AbortSignal.any([context.signal,AbortSignal.timeout(3000)]);
            try { await readTurn({...context,signal:scope},running); }
            catch (readError) { evidence.cleanupTerminalReadError=errorDetail(readError).message; }
          }
        }
        throw error;
      }
    } });
  } catch (error) {
    const message = errorDetail(error).message;
    if (!special.checks.some(item => item.status !== 'passed' && item.detail === message)) {
      check('执行到用例验收检查点', error.status === 'precondition-unmet' || error.blocked || signal.aborted || error.name === 'TimeoutError' || isCdpUnavailable(error) ? 'unverified' : 'failed', message);
    }
    evidence.reason = message;
    throw error;
  } finally {
    evidence.finishedAt=Date.now();
    if (row.turns.some(turn=>turn.submitted_part_ids?.length&&!turn.submission_receipt?.operationId))
      special.missing.push('恢复用例提交 operationId');
    for (const turn of row.turns) {
      if (turn.engine_receipt&&!special.artifacts.includes(turn.engine_receipt)) special.artifacts.push(turn.engine_receipt);
    }
    await checkpoint();
  }
}
