import {revealWorkspaceAction} from './desktop-controls.mjs';
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { evaluate, evaluateReadOnly } from "./lib-cdp.mjs";
import { errorDetail } from "./storage.mjs";
import { validOperationId } from "./submission-receipt.mjs";

const activeWorkspaceKeys = ["mobilework.react.activeWorkspace", "openwork.react.activeWorkspace"];
const draftWorkspaceKeys = ["mobilework.react.newTaskDraftWorkspace", "openwork.react.newTaskDraftWorkspace"];

function expression(fn, args) {
  return "(" + fn.toString() + ")(" + args.map(arg => JSON.stringify(arg)).join(",") + ")";
}

function page({client, signal, cdpTimeoutMs = 5000}, fn, ...args) {
  signal.throwIfAborted();
  return evaluate(client, expression(fn, args), {timeoutMs:cdpTimeoutMs, signal});
}

function readPage({client, signal, cdpTimeoutMs = 2500}, fn, ...args) {
  signal.throwIfAborted();
  return evaluateReadOnly(client, expression(fn, args), {timeoutMs:cdpTimeoutMs, signal});
}

async function wait(context, label, probe, deadline) {
  do {
    context.signal.throwIfAborted();
    const result = await probe();
    if (result) return result;
    await sleep(250, undefined, {signal:context.signal});
  } while (Date.now() < deadline);
  throw Object.assign(Error(label), {name:"TimeoutError"});
}

function selectFinal(messages, sessionId, parentId) {
  return messages.filter(m => m.info?.parentID === parentId && m.info.role === "assistant" &&
    (!m.info.sessionID || m.info.sessionID === sessionId) && !m.info.error &&
    m.info.time?.completed && m.info.finish && !["tool-calls","unknown"].includes(m.info.finish)).at(-1);
}

function clickWorkspaceEntry(current, workspaceId, sessionId) {
  if (location.hash.split("?")[0] !== current) return false;
  const group = document.getElementById(workspaceId);
  if (!group?.closest('[data-testid="workspace-scroll"]')) return false;
  const entry = sessionId
    ? group.querySelector("#"+CSS.escape(sessionId))?.querySelector('[data-sidebar="menu-sub-button"][data-depth="0"]')
    : group.querySelector('[data-workspace-row-header] [data-workspace-actions] > button[data-slot="tooltip-trigger"]:not([aria-haspopup])');
  if (!entry || entry.disabled || entry.getAttribute("aria-disabled") === "true" || !entry.getClientRects().length) return false;
  entry.click();
  return true;
}

function boundWorkspace(route, workspaceId, draft, activeKeys, draftKeys) {
  const readKey = keys => { for (const k of keys) { const v = localStorage.getItem(k); if (v != null) return v; } return null; };
  return location.hash.split("?")[0] === route && readKey(activeKeys) === workspaceId &&
    (!draft || (readKey(draftKeys) === workspaceId &&
      !!document.querySelector('[data-home-guide="composer"] [contenteditable="true"][data-lexical-editor="true"]')));
}

function peerView(route, workspaceId, parentId, answerId, activeKeys, draftKeys) {
  const readKey = keys => { for (const k of keys) { const v = localStorage.getItem(k); if (v != null) return v; } return null; };
  const actual = location.hash.split("?")[0];
  const matches = actual === route && readKey(activeKeys) === workspaceId &&
    readKey(draftKeys) === workspaceId;
  const panel = '[data-session-messages="true"]:not([aria-hidden="true"])';
  const visible = (id, role) => {
    const exact = panel+' [data-message-role="'+role+'"][data-message-id="'+CSS.escape(id)+'"]';
    return Array.from(document.querySelectorAll(exact)).some(node =>
      node.getClientRects().length && !node.closest('[aria-hidden="true"]'));
  };
  return {route:actual, matches, original_visible:visible(parentId,"user") || visible(answerId,"assistant")};
}

async function activate(context, target, fromRoute, targetRoute, evidence, sessionId) {
  const {network, save, signal} = context;
  signal.throwIfAborted();
  const action = {target_id:target.id, route:targetRoute, requested_at:Date.now(),
    entrypoint:sessionId ? "sidebar-session" : "sidebar-new-task"};
  evidence.switches.push(action);
  await save();
  const since = network.length;
  signal.throwIfAborted();
  action.navigation_attempted_at = Date.now();
  try {
    let changed = await page(context, clickWorkspaceEntry, fromRoute, target.id, sessionId ?? null);
    if(changed===false && !sessionId && await revealWorkspaceAction(context.client,signal,fromRoute,target.id)){
      changed=await page(context,clickWorkspaceEntry,fromRoute,target.id,null);
    }
    if (changed === false) {
      action.navigation_rejected_at = Date.now();
      throw Error("本题工作区的侧栏入口不可用，未执行切换");
    }
    if (changed !== true) action.navigation_reply_error = {message:"侧栏点击未返回明确的执行回执"};
  } catch (error) {
    if (error.code !== "CDP_TIMEOUT") throw error;
    // The click may already have run. Only read the destination after a lost reply.
    action.navigation_reply_error = errorDetail(error);
  }
  await wait(context, "等待产品绑定目标工作区超时", () => readPage(context,
    boundWorkspace, targetRoute, target.id, !sessionId, activeWorkspaceKeys, draftWorkspaceKeys), Date.now()+15000);
  action.entered_at = Date.now();
  await save();
  return {action, since};
}

function recordBrowserList(context, {action, since}) {
  const path = "/workspace/"+encodeURIComponent(action.target_id)+"/sessions";
  const requests = context.network.slice(since).filter(r => r.method === "GET" && r.workspaceId === action.target_id &&
    r.path === path && r.started_at >= action.navigation_attempted_at &&
    r.http_status >= 200 && r.http_status < 300 && r.request_id);
  const receipts = new Map(requests.filter(r => r.operation_id_source === "response_header" &&
    validOperationId(r.operationId)).map(r => [r.operationId, r]));
  const matched = receipts.size === 1 ? receipts.values().next().value : null;
  const browserRequest = matched ?? requests[0];
  if (!browserRequest) return;
  action.request_id = browserRequest.request_id;
  action.http_status = browserRequest.http_status;
  if (matched) {
    action.operationId = matched.operationId;
    action.operation_id_source = matched.operation_id_source;
  }
  if (receipts.size > 1) action.list_receipt_ambiguous = true;
}

async function recordList(context, {action}) {
  const scope = AbortSignal.any([context.signal, AbortSignal.timeout(6000)]);
  try {
    const parsed = await context.readWorkspaceSessions(action.target_id, scope);
    const rows = Array.isArray(parsed) ? parsed : parsed?.items ?? parsed?.sessions;
    assert(Array.isArray(rows), "工作区会话列表格式无法核验");
    const ids = rows.map(item => item?.id ?? item?.sessionId);
    assert(ids.every(id => typeof id === "string"), "会话列表缺少标识");
    action.listed_session_ids = ids;
    action.list_source = "workspace-service-readback";
  } catch (error) {
    action.list_error = errorDetail(error);
  }
}

async function restoreAfterFailure(context, originalRoute, peerRoute, evidence) {
  const {signal, campaignSignal, cleanupClient} = context;
  if (campaignSignal?.aborted) return;
  if (signal.aborted && (!campaignSignal || !cleanupClient || signal.reason?.name !== "TimeoutError")) return;
  const cleanup = {
    ...context,
    client:cleanupClient ?? context.client,
    signal:AbortSignal.any([campaignSignal ?? signal, AbortSignal.timeout(3000)]),
    cdpTimeoutMs:1000,
  };
  const route = await readPage(cleanup, () => location.hash.split("?")[0]);
  if (route === originalRoute) return;
  assert(route === peerRoute, "当前路由已离开本题工作区，不执行切换");
  await activate(cleanup, context.ws, peerRoute, originalRoute, evidence, evidence.sessionId);
}

export async function switchWhileRunning(context, turn, draftRoute) {
  const {ws, peer, readEngine, row, save, signal} = context;
  assert(peer && ws.id !== peer.id, "缺少备用工作区 B");
  const sid = turn.sessionId, endpoint = "/session/" + encodeURIComponent(sid) + "/message";
  const originalRoute = draftRoute + "/" + encodeURIComponent(sid);
  const evidence = row.scenario_evidence.workspace = {workspace_a:ws.id, workspace_b:peer.id, sessionId:sid,
    parent_message_id:turn.messageID, switches:[]};
  const turnDeadline = turn.started_at + context.job.timeout_s * 1000;
  // The first Coder worker alone can spend 30s starting. Keep the original
  // case signal and turn deadline across startup retries; do not resubmit.
  evidence.wait_started_at = Date.now();
  evidence.accept_deadline_at = turnDeadline;
  const accepted = await wait(context, "等待 A 引擎记录该轮用户消息超时", async () => {
    let messages;
    try { messages = await readEngine(endpoint); }
    catch(error) { if(error.httpStatus === 404)return null; throw error; }
    assert(Array.isArray(messages), "A 引擎消息列表格式无法核验");
    return messages.some(m => m.info?.id === turn.messageID && m.info.role === "user" &&
      (!m.info.sessionID || m.info.sessionID === sid)) ? messages : null;
  }, turnDeadline);
  if (selectFinal(accepted, sid, turn.messageID)) throw Object.assign(Error("离开 A 前任务已结束，运行中切换的条件未触发"), {blocked:true});
  evidence.accepted_at = Date.now();
  const peerRoute = "#/workspace/" + encodeURIComponent(peer.id) + "/session";
  const listScope = new AbortController();
  let toB, back, answer, peerList, listEvidence;
  try {
    toB = await activate(context, peer, originalRoute, peerRoute, evidence);
    peerList = recordList({...context, signal:AbortSignal.any([signal,listScope.signal])}, toB);
    answer = await wait(context, "驻留 B 期间未观察到 A 原轮结束", async () => {
      const messages = await readEngine(endpoint);
      return selectFinal(messages, sid, turn.messageID);
    }, turnDeadline);
    Object.assign(evidence, {background_assistant_id:answer.info.id, background_completed_at:answer.info.time.completed,
      background_text:(answer.parts ?? []).filter(p => p.type === "text" && !p.synthetic && !p.ignored).map(p => p.text).join("")});
    try {
      evidence.peer_view = await readPage(context, peerView, peerRoute, peer.id, turn.messageID, answer.info.id,
        activeWorkspaceKeys, draftWorkspaceKeys);
    } catch (error) {
      signal.throwIfAborted();
      evidence.peer_view_error = errorDetail(error);
    }
    recordBrowserList(context, toB);
    await save();
    back = await activate(context, ws, peerRoute, originalRoute, evidence, sid);
    recordBrowserList(context, back);
    listEvidence = Promise.all([peerList, recordList(context, back)]).then(() => {
      recordBrowserList(context, toB);
      recordBrowserList(context, back);
    });
  } catch (error) {
    const alreadyReturning = evidence.switches.some(action => action.route === originalRoute && action.navigation_attempted_at);
    if (toB && !alreadyReturning) recordBrowserList(context, toB);
    listScope.abort();
    await peerList;
    if (!alreadyReturning) {
      try {
        await restoreAfterFailure(context, originalRoute, peerRoute, evidence);
      } catch (cleanupError) {
        evidence.return_cleanup_error = errorDetail(cleanupError);
        await save().catch(() => {});
      }
    }
    throw error;
  }
  await save();
  signal.throwIfAborted();
  return {listEvidence};
}
