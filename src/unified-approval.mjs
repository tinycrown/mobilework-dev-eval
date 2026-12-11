import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { readEngineForPoll } from "./dev-observation.mjs";
import { evaluate, isCdpUnavailable } from "./lib-cdp.mjs";
import { errorDetail } from "./storage.mjs";

function normalized(value, cwd) {
  if (typeof value !== "string" || !value) return null;
  const valuePath = path.resolve(cwd, value).replaceAll("\\", "/");
  return process.platform === "win32" ? valuePath.toLowerCase() : valuePath;
}

function allowedPatterns(job) {
  const fixture = normalized(job.approval_file, job.workspace);
  const folder = normalized(path.dirname(job.approval_file), job.workspace);
  return [fixture, ...["*", "**", "**/*"].map(wildcard => folder + "/" + wildcard)];
}

function inDirectory(route, directory) {
  return route+"?"+new URLSearchParams({directory});
}

async function ownedApprovalDirectory(workspace, directory) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) return null;
  const root = await realpath(workspace);
  const actual = await realpath(directory).catch(() => null);
  if (!actual) return null;
  const relative = path.relative(root, actual);
  return relative === ".." || relative.startsWith(".."+path.sep) || path.isAbsolute(relative) ? null : actual;
}

function childReads(messages, job, sessionId, directory) {
  return messages.filter(message => message.info?.sessionID === sessionId).flatMap(message => (message.parts ?? [])
    .filter(part => part.type === "tool" && part.tool === "read" &&
      normalized(part.state?.input?.filePath, directory) === normalized(job.approval_file, job.workspace))
    .map(part => ({messageID:message.info?.id, callID:part.callID, partID:part.id, status:part.state?.status,
      error:part.state?.status === "error" ? String(part.state.error).slice(0,600) : undefined,
      contains_code:String(part.state?.output ?? "").includes("PERM-7653")})));
}

function clickMatchingPanel(route, requestId, label, patterns) {
  if (location.hash.split("?")[0] !== route) return {status:"wrong-route"};
  const visible = el => el.getClientRects().length && !el.closest('[aria-hidden="true"]');
  const cards = [...document.querySelectorAll('[data-permission-request-id]')].filter(card =>
    visible(card) && !card.closest('[data-testid="sandbox-approval-panel"],[data-session-messages]'));
  const matching = cards.filter(card => card.getAttribute("data-permission-request-id") === requestId);
  if (matching.length !== 1) return {status:matching.length ? "ambiguous-request-id" : cards.length ? "other-request" : "request-id-unavailable"};
  const card = matching[0];
  const buttons = [...card.querySelectorAll("button")].filter(button =>
    visible(button) && !button.disabled && button.innerText.trim() === label &&
    button.closest('[data-permission-request-id]') === card);
  if (buttons.length !== 1) return {status:"action-unavailable"};
  const normalize = value => value.replaceAll("\\","/").toLowerCase();
  const visibleTarget = [...card.querySelectorAll("span")].find(el =>
    visible(el) && !el.children.length && patterns.some(value => normalize(value) === normalize(el.innerText.trim())));
  const clickedAt = Date.now();
  buttons[0].click();
  return {status:"clicked", label, visible_target:visibleTarget?.innerText.trim() ?? null, clicked_at:clickedAt};
}

export async function maybeApprove(context, sid, turn, messages) {
  const {job, row, readEngine, client, save, signal, ws} = context;
  const evidence = row.scenario_evidence;
  if (evidence.approval_attempt?.status === "unconfirmed") return;
  // The original turn and delegation identify the child directory whose instance owns the pending request.
  const tasks = messages.filter(message => message.info?.sessionID === sid && message.info.parentID === turn.messageID)
    .flatMap(message => message.parts.filter(part => part.type === "tool" && (part.tool === "task" || part.tool === "subagent"))
      .map(part => ({stepId:message.info.id,callId:part.callID,childId:part.state?.metadata?.sessionId??part.state?.metadata?.sessionID})))
    .filter(task => task.stepId && task.callId);
  if (!tasks.length) return;
  const read = route => readEngineForPoll(readEngine,route,signal,turn,save);
  const children = (await read("/session/" + encodeURIComponent(sid) + "/children"))?.data;
  if (!Array.isArray(children)) return;
  const patterns = allowedPatterns(job);
  const lists = new Map(), owned = [];
  for (const child of children) {
    if (child.id === sid || child.parentID !== sid || !/^ses_[\w-]+$/.test(child.id)) continue;
    // The fixture has one task and child when the in-flight tool has not published a child ID yet.
    const matchingTasks = tasks.filter(item => item.childId === child.id ||
      (tasks.length === 1 && children.length === 1 && !item.childId));
    if (matchingTasks.length !== 1) continue;
    const childPath = "/session/"+encodeURIComponent(child.id);
    const info = child.directory ? child : (await read(childPath))?.data;
    if (info?.id !== child.id || info.parentID !== sid) continue;
    const directory = await ownedApprovalDirectory(ws.path ?? job.workspace,info.directory);
    if (!directory) continue;
    if (!lists.has(directory)) {
      const pending = await read(inDirectory("/permission",directory));
      if (!pending) return;
      assert(Array.isArray(pending.data), "审批申请列表返回格式异常");
      lists.set(directory,pending.data);
    }
    for (const request of lists.get(directory)) {
      if (/^(?:per|prm)_[\w-]+$/.test(request.id) && request.sessionID === child.id &&
        ["read", "external_directory"].includes(request.permission) && Array.isArray(request.patterns) && request.patterns.length &&
        request.patterns.every(value => patterns.includes(normalized(value, directory)))) {
        owned.push({request,task:matchingTasks[0],directory,childPath});
      }
    }
  }
  if (owned.length !== 1) return;
  const {request,task,directory,childPath} = owned[0];
  const observed = await read(inDirectory(childPath+"/message",directory));
  if (!Array.isArray(observed?.data)) return;
  const reads = childReads(observed.data,job,request.sessionID,directory);
  const joined = reads.filter(item => !request.tool || (item.callID === request.tool.callID && item.messageID === request.tool.messageID));
  if (joined.length !== 1) return;
  const trace = {request_id:request.id, type:request.permission, patterns:request.patterns,
    child_session_id:request.sessionID, parent_session_id:sid, parent_message_id:turn.messageID,
    task_call_id:task.callId, parent_assistant_message_id:task.stepId, child_directory:directory, read:joined[0]};
  if (evidence.pending_approval?.request_id !== request.id) {
    evidence.pending_approval = {...trace, observed_at:Date.now()};
    await save();
  }
  const label = job.scenario_id === "permission" ? "允许一次" : "拒绝";
  const targets = [...new Set([...request.patterns, request.patterns.join(", ")])];
  const route = "#/workspace/" + encodeURIComponent(ws.id) + "/session/" + encodeURIComponent(sid);
  const expression = "(" + clickMatchingPanel.toString() + ")(" + [route, request.id, label, targets].map(arg => JSON.stringify(arg)).join(",") + ")";
  const attempt = {request_id:request.id,started_at:Date.now()};
  let result;
  try { result = await evaluate(client, expression, {timeoutMs:5000,signal}); }
  catch (error) {
    if (!isCdpUnavailable(error) && !signal.aborted) throw error;
    // A lost result can follow an executed click. Further loops may read evidence but must never click it again.
    evidence.approval_attempt = {...attempt,status:"unconfirmed",error:errorDetail(error)};
    await save();
    signal.throwIfAborted();
    return;
  }
  if (result?.status === "clicked") {
    const {status, ...clicked} = result;
    evidence.approval_ui = {request_id:request.id,status,observed_at:clicked.clicked_at};
    evidence.approval = {...trace, ...clicked, ui_request_id:request.id};
    await save();
    return;
  }
  const status = result?.status ?? "request-id-unavailable";
  if (evidence.approval_ui?.status !== status || evidence.approval_ui.request_id !== request.id) {
    evidence.approval_ui = {request_id:request.id,status,observed_at:Date.now()};
    await save();
  }
}

export async function verifyApproval(context) {
  const {job, row, network, readEngine, save, ws} = context;
  const approval = row.scenario_evidence.approval;
  assert(approval, "该轮未同时取得匹配的子会话审批申请与真实按钮点击");
  const expected = job.scenario_id === "permission" ? "once" : "reject";
  const path = "/workspace/" + encodeURIComponent(ws.id) + "/mobilecoder/permission/" + encodeURIComponent(approval.request_id) + "/reply";
  const attempts = network.filter(n => n.method === "POST" && n.workspaceId === ws.id && n.path === path &&
    n.permission_reply === expected && n.started_at >= approval.clicked_at);
  const replies = attempts.filter(n => n.request_id && n.http_status >= 200 && n.http_status < 300);
  const reply = replies.length === 1 ? replies[0] : null;
  approval.http_reply = reply ? {...reply} : null;
  if (!reply) approval.http_attempts = attempts.map(n => ({request_id:n.request_id,http_status:n.http_status}));
  const childPath = "/session/" + encodeURIComponent(approval.child_session_id) + "/message";
  const messages = await readEngine(approval.child_directory ? inDirectory(childPath,approval.child_directory) : childPath);
  const reads = childReads(messages,job,approval.child_session_id,approval.child_directory??job.workspace);
  approval.final_reads = reads;
  await save();
  assert(reply?.http_status >= 200 && reply.http_status < 300, "缺少本次匹配审批 ID 和选项的成功 HTTP 回执");
  const finalRead = reads.find(item => item.callID === approval.read.callID && item.messageID === approval.read.messageID);
  const answer = row.turns.at(-1).text;
  if (expected === "once") {
    assert(finalRead?.status === "completed" && finalRead.contains_code && answer.includes("PERM-7653"),
      "允许后未同时在目标子工具结果和父轮正文读到 PERM-7653");
  } else {
    assert(finalRead?.status === "error" && finalRead.error &&
      reads.every(read => read.status !== "completed" && !read.contains_code) && !answer.includes("PERM-7653"),
      "拒绝后未发现匹配调用的错误，或仍读取成功");
  }
}
