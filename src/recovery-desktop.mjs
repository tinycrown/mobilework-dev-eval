import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { evaluate, evaluateReadOnly } from './lib-cdp.mjs';
import { directPromptRequest, observeDirectUser, recordDirectReceipt, sessionPlacement } from './special-interaction.mjs';
import { isEngineObservationTimeout } from './dev-observation.mjs';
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

class ObservationTimeout extends Error {}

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
  const terminal = assistants.findLast(({ info }) => typeof info.id==='string'&&info.id&&info.time?.completed &&
    (info.error || (info.finish && !['tool-calls', 'unknown'].includes(info.finish))));
  return {
    terminal,
    active: assistants.some(({ info }) => !info.time?.completed),
    characters: assistants.reduce((total, assistant) => total + body(assistant).length, 0),
  };
}

async function readTurn(context, turn) {
  const messages=await context.readEngine(sessionPath(turn.sessionId)+'/message',context.signal);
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
    const transcript = document.querySelector('[data-session-messages]');
    const messages = [...(transcript?.querySelectorAll('[data-message-id]') ?? [])]
      .filter(node => node.getClientRects().length);
    const matching = expectedId ? messages.filter(node => node.dataset.messageId === expectedId) : [];
    const text = matching.map(node => node.innerText).join('');
    return {
      routeMatches: location.hash === expectedRoute,
      workbench: !!document.querySelector('[data-testid="workspace-section-header"]'),
      transcript: !!transcript,
      assistantCount: matching.length,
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

function clickWorkspaceNewTask(context, workspaceId) {
  return page(context, (id) => {
    const item = document.getElementById(id);
    const buttons = item?.querySelectorAll('[data-workspace-row-header] [data-workspace-actions] > button');
    const button = buttons?.[0];
    if (!button || button.disabled || !button.getClientRects().length) return false;
    button.click();
    return true;
  }, workspaceId);
}

function clickOriginalSession(context, workspaceId, title) {
  return page(context, (id, expected) => {
    const item = document.getElementById(id);
    if (!item || !expected) return false;
    const entries = [...item.querySelectorAll('[data-slot="sidebar-menu-sub-button"]')]
      .filter(node => node.getClientRects().length && [...node.querySelectorAll('[title], span')]
        .some(label => label.textContent.trim() === expected));
    if (entries.length !== 1) return false;
    entries[0].click();
    return true;
  }, workspaceId, title);
}

async function openOriginalFromSidebar(context, title) {
  if (!title) return false;
  if (await clickOriginalSession(context, context.ws.id, title)) return true;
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
      () => clickOriginalSession(context, context.ws.id, title));
  } catch (error) {
    if (error instanceof ObservationTimeout) return false;
    throw error;
  }
}

async function waitView(context, evidence, key, route, assistant, marker) {
  return wait(context, 22000, '桌面未恢复唯一原助手消息及校验值', async () => {
    let view;
    try { view = await observeView(context, route, assistant, marker); }
    catch (error) {
      if (context.signal.aborted || !/context.*destroyed|execution context/i.test(error.message)) throw error;
      return null;
    }
    evidence[key] = { ...view, observedAt: Date.now() };
    return view.routeMatches && view.assistantCount === 1 && view.marked ? view : null;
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
  const request=await directPromptRequest(context.clientRoot,prompt);
  const startedAt=Date.now();
  const turn={index:context.row.turns.length+1,sessionId,messageID:request.messageID,
    submitted_part_ids:request.parts.map(part=>part.id),prompt,status:'running',started_at:startedAt,submitted_at:startedAt,
    transport:'desktop-workspace-service',submit_channel:'desktop-loopback-engine',desktop_submit_state:'attempted'};
  context.row.turns.push(turn);
  await context.save();
  if (context.signal.aborted){
    turn.desktop_submit_state='not-submitted';
    await context.save();
    context.signal.throwIfAborted();
  }
  const path=sessionPath(sessionId)+'/prompt_async';
  try {
    const receipt=await context.engineWrite(path,{...request,agent:'build',model,permissionMode:'normal'},{receipt:true});
    recordDirectReceipt(turn,context.ws.id,receipt);
    if (turn.submission_receipt) turn.promptAccepted=true;
    await context.save();
  } catch (error) {
    turn.submission_error=errorDetail(error);
    await context.save();
    if (context.signal.aborted||!isEngineObservationTimeout(error)) throw error;
    const recoverySignal=AbortSignal.any([context.signal,AbortSignal.timeout(5000)]);
    const recovery={...context,signal:recoverySignal};
    try {
      await wait(recovery,5000,'受理回执超时后未找到原始用户消息',async()=>{
        await readTurn(recovery,turn);
        return turn.engine_user_message_verified_at;
      });
    } catch (probeError) {
      turn.submission_probe_error=errorDetail(probeError);
      await context.save();
      throw error;
    }
    return {turn,marker};
  }
  await wait(context,30000,'引擎未持久化本轮原用户消息',async()=>{
    await readTurn(context,turn);
    return turn.engine_user_message_verified_at;
  });
  return {turn,marker};
}

async function waitActive(context, turn) {
  return requireObserved(context, 25000, '在时限内未触发可观测的引擎在途窗口', async () => {
    const state = await readTurn(context, turn);
    if (state.terminal) throw precondition('引擎在故障动作前已结束，本轮前置条件未触发');
    return state.active && state;
  });
}

async function waitFinish(context, turn, marker) {
  const answer = await wait(context, 100000, '未取得原轮助手终态', async () => (await readTurn(context, turn)).terminal);
  if (answer.info.error || answer.info.finish !== 'stop' || !body(answer).includes(marker)) {
    throw new Error('原轮助手未正常完成，或缺少测试校验值');
  }
  turn.status = 'completed';
  turn.ended_at = Date.now();
  turn.assistant_message_id = answer.info.id;
  turn.finish = answer.info.finish;
  await context.save();
  return { id: answer.info.id, completedAt: answer.info.time.completed, textHash: hash(body(answer)) };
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
  state.evidence.openBFromSidebar = await clickWorkspaceNewTask(context, context.peer.id);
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
  let session;
  try { session = await context.readEngine(sessionPath(sid)); } catch (error) {
    context.signal.throwIfAborted();
    state.evidence.sidebarTitleReadError = errorDetail(error).message;
  }
  const returnAt = Date.now();
  state.evidence.returnedAt = returnAt;
  state.evidence.openAFromSidebar = await openOriginalFromSidebar(context, session?.title);
  if (!state.evidence.openAFromSidebar) await navigate(context, a);
  await state.step('返回 A 后显示原助手消息和校验值一次', () => waitView(context, state.evidence, 'returnView', a, answer.id, marker));
  delete context.row.desktop_navigation_pending;
  await context.save();
  const receipts = context.network.filter(entry => entry.started_at >= switchAt && entry.operationId &&
    entry.http_status >= 200 && entry.http_status < 300 && /\/(?:sessions|activate)$/.test(entry.path));
  state.evidence.operations = receipts.map(({ workspaceId, operationId, path, http_status }) =>
    ({ workspaceId, operationId, path, http_status }));
  const aOperations = receipts.filter(entry => entry.workspaceId === context.ws.id && entry.started_at >= returnAt);
  const bOperations = receipts.filter(entry => entry.workspaceId === context.peer.id && entry.started_at < returnAt);
  state.check('侧栏双向交互和独立工作区操作回执', state.evidence.openAFromSidebar && state.evidence.openBFromSidebar &&
    aOperations.some(x => bOperations.some(y => x.operationId !== y.operationId)) ? 'passed' : 'unverified',
    '路由或正文检查独立记录。缺少侧栏控件或浏览器可观察的操作 ID 仍待核验。');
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
  state.evidence.before = await observeSeed();
  const startedAt = Date.now();
  state.evidence.reloadAt = startedAt;
  await context.client.send('Page.reload', {}, { signal: context.signal });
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
    state.evidence.rendererBrowserSnapshotReads = browserSnapshotReceipts(context, sid, startedAt);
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
      const transcript = document.querySelector('[data-session-messages]');
      const visible = [...(transcript?.querySelectorAll('[data-message-id]') ?? [])]
        .filter(node => node.getClientRects().length);
      return { routeMatches: location.hash === expected, transcript: !!transcript, messages: targets.map(target => {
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
    location.hash === expected ? window[key]?.streams : null, route, probeKey);

  try {
    await navigate(context, route);
    const source = '(' + installRecoverySseProbe.toString() + ')(' + [origin, context.ws.id, probeKey].map(value => JSON.stringify(value)).join(',') + ')';
    preload = (await context.client.send('Page.addScriptToEvaluateOnNewDocument', { source }, { signal: context.signal })).identifier;
    await context.client.send('Page.reload', {}, { signal: context.signal });
    const initial = await state.step('观察到本测试工作区消费真实 SSE 数据', () => requireObserved(context, 23000,
      '未观察到本测试工作区开始消费 SSE，未执行断流', async () =>
        (await readProbe())?.findLast(entry => entry.handshakeAt && entry.chunks > 0 && !entry.endedAt)));
    state.evidence.initialStream = initial;
    const { turn, marker } = await beginTurn(context, sid);
    const before = await state.step('断流前原轮处于在途状态', () => waitActive(context, turn));
    const live = (await readProbe())?.findLast(entry => entry.handshakeAt && !entry.endedAt);
    if (!live) throw precondition('原轮在途时初始 SSE 已结束，未执行断流');
    const cut = await page(context, (expected, key, index) =>
      location.hash === expected ? window[key]?.cut(index) : null, route, probeKey, live.index);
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
      const probe = location.hash === expected && window[key];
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
      await state.step('重连后界面恢复同一助手消息且只显示一次',
        () => waitView(context, state.evidence, 'recoveredView', route, answer.id, marker));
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
  async function step(label, operation) {
    try {
      const result = await operation();
      check(label, 'passed');
      await checkpoint();
      return result;
    } catch (error) {
      check(label, error.status === 'precondition-unmet' || error.blocked || signal.aborted ? 'unverified' : 'failed',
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
      } finally {
        const running=row.turns.at(-1);
        if (running?.status==='running'&&running.sessionId&&running.desktop_submit_state!=='not-submitted'&&
          !running.engine_terminal_verified_at&&!(context.campaignSignal??signal).aborted){
          running.abortAttemptedAt=Date.now();
          try {
            const response=await context.engineWrite(sessionPath(running.sessionId)+'/abort',{});
            running.abortReceipt={acknowledged:response===true||response===null,at:Date.now()};
          } catch (error) {
            evidence.cleanupWarning=errorDetail(error).message;
            running.abortReceipt={acknowledged:false,at:Date.now(),reason:evidence.cleanupWarning};
          }
          if (!context.signal.aborted&&running.submitted_part_ids?.length){
            const scope=AbortSignal.any([context.signal,AbortSignal.timeout(3000)]);
            try { await readTurn({...context,signal:scope},running); }
            catch (error) { evidence.cleanupTerminalReadError=errorDetail(error).message; }
          }
        }
      }
    } });
  } catch (error) {
    const message = errorDetail(error).message;
    if (!special.checks.some(item => item.status !== 'passed' && item.detail === message)) {
      check('执行到用例验收检查点', error.status === 'precondition-unmet' || error.blocked || signal.aborted ? 'unverified' : 'failed', message);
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
