import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { evaluate } from "./lib-cdp.mjs";

function page(client, fn, ...args) {
  return evaluate(client, "(" + fn.toString() + ")(" + args.map(arg => JSON.stringify(arg)).join(",") + ")", {timeoutMs:5000});
}

async function wait(context, label, probe, deadline) {
  do {
    context.signal.throwIfAborted();
    const result = await probe();
    if (result) return result;
    await sleep(250, undefined, {signal:context.signal});
  } while (Date.now() < deadline);
  throw Error(label);
}

function selectFinal(messages, parentId) {
  return messages.filter(m => m.info?.parentID === parentId && m.info.role === "assistant" &&
    m.info.time?.completed && m.info.finish && !["tool-calls","unknown"].includes(m.info.finish)).at(-1);
}

async function activate(context, target, targetRoute, evidence) {
  const {client, network, save} = context;
  const action = {target_id:target.id, route:targetRoute, requested_at:Date.now()};
  evidence.switches.push(action);
  const since = network.length;
  await save();
  await page(client, route => {location.hash = route;}, targetRoute);
  await wait(context, "工作区工作台未显示", () => page(client, route =>
    location.hash === route && !!document.querySelector('[data-testid="workspace-section-header"]'), targetRoute), Date.now()+15000);
  action.entered_at = Date.now();
  await save();
  return {action, since};
}

async function recordList(context, target, {action, since}) {
  const {client, network, save} = context;
  const request = await wait(context, "工作区切换没有触发可关联的会话列表 HTTP 回执", () =>
    network.slice(since).find(r => r.method === "GET" && r.path.includes("/" + target.id + "/") &&
      /\/sessions?$/.test(r.path) && r.http_status >= 200 && r.http_status < 300 && r.finished_at), Date.now()+12000);
  action.request_id = request.request_id;
  action.operationId = request.operationId;
  action.http_status = request.http_status;
  const body = await client.send("Network.getResponseBody", {requestId:request.request_id});
  const parsed = JSON.parse(body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body);
  const rows = Array.isArray(parsed) ? parsed : parsed.items ?? parsed.sessions;
  assert(Array.isArray(rows), "工作区会话列表格式无法核验");
  action.listed_session_ids = rows.map(item => item.id ?? item.sessionId);
  assert(action.listed_session_ids.every(id => typeof id === "string"), "会话列表缺少标识");
  await save();
}

export async function switchWhileRunning(context, turn, draftRoute) {
  const {ws, peer, readEngine, row, client, save} = context;
  assert(peer && ws.id !== peer.id, "缺少备用工作区 B");
  const sid = turn.sessionId, endpoint = "/session/" + encodeURIComponent(sid) + "/message";
  const originalRoute = draftRoute + "/" + encodeURIComponent(sid);
  const evidence = row.scenario_evidence.workspace = {workspace_a:ws.id, workspace_b:peer.id, sessionId:sid,
    parent_message_id:turn.messageID, switches:[]};
  const accepted = await readEngine(endpoint);
  assert(accepted.some(m => m.info?.id === turn.messageID && m.info.role === "user"), "A 引擎无该轮受理记录");
  if (selectFinal(accepted, turn.messageID)) throw Object.assign(Error("离开 A 前任务已结束，运行中切换的条件未触发"), {blocked:true});
  evidence.accepted_at = Date.now();
  const peerRoute = "#/workspace/" + encodeURIComponent(peer.id) + "/session";
  const toB = await activate(context, peer, peerRoute, evidence);
  const answer = await wait(context, "驻留 B 期间未观察到 A 原轮结束", async () => {
    const messages = await readEngine(endpoint);
    return selectFinal(messages, turn.messageID);
  }, turn.started_at + context.job.timeout_s * 1000);
  Object.assign(evidence, {background_assistant_id:answer.info.id, background_completed_at:answer.info.time.completed,
    background_text:(answer.parts ?? []).filter(p => p.type === "text" && !p.synthetic && !p.ignored).map(p => p.text).join("")});
  evidence.peer_view = await page(client, (route, parentId, answerId) => ({
    route:location.hash, matches:location.hash === route, original_visible:[...document.querySelectorAll("[data-message-id]")].some(el =>
      el.getClientRects().length && [parentId, answerId].includes(el.dataset.messageId))
  }), peerRoute, turn.messageID, answer.info.id);
  await save();
  try {
    await recordList(context, peer, toB);
  } finally {
    const back = await activate(context, ws, originalRoute, evidence);
    await recordList(context, ws, back);
  }
  if (answer.info.time.completed < toB.action.entered_at) {
    throw Object.assign(Error("A 的引擎终态先于 B 激活，未触发后台完成条件"), {blocked:true});
  }
  assert(evidence.peer_view.matches && !evidence.peer_view.original_visible &&
    !toB.action.listed_session_ids.includes(sid), "B 的会话内容混入 A 原轮");
  assert(evidence.switches[1].listed_session_ids.includes(sid), "返回 A 的会话列表缺少原会话");
  assert(evidence.background_text.includes("RUN-A-294"), "A 后台原轮的回答缺少 RUN-A-294");
}

export function verifyWorkspaceTurn(row, turn) {
  const evidence = row.scenario_evidence.workspace;
  assert(evidence.background_assistant_id === turn.assistant_message_id &&
    turn.visible_text.includes("RUN-A-294"), "回到 A 未显示原轮的相同助手回复");
  const ids = evidence.switches.map(action => action.operationId);
  assert(ids.every(Boolean) && new Set(ids).size === 2, "两次工作区操作未采到各自的 operationId");
}
