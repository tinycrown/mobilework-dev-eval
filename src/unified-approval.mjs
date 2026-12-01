import assert from "node:assert/strict";
import path from "node:path";
import { evaluate } from "./lib-cdp.mjs";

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

function childReads(messages, job) {
  return messages.flatMap(message => (message.parts ?? [])
    .filter(part => part.type === "tool" && part.tool === "read" &&
      normalized(part.state?.input?.filePath, job.workspace) === normalized(job.approval_file, job.workspace))
    .map(part => ({messageID:message.info?.id, callID:part.callID, partID:part.id, status:part.state?.status,
      error:part.state?.status === "error" ? String(part.state.error).slice(0,600) : undefined,
      contains_code:String(part.state?.output ?? "").includes("PERM-7653")})));
}

function clickMatchingPanel(patterns, label, rootId) {
  if (!location.hash.split("/").includes(rootId)) return null;
  const normalize = value => value.replaceAll("\\","/").toLowerCase();
  const matches = [...document.querySelectorAll("span")].filter(el =>
    el.getClientRects().length && !el.children.length && !el.closest('[data-testid="sandbox-approval-panel"],[data-session-messages]') &&
    patterns.some(value => normalize(value) === normalize(el.innerText.trim())));
  if (matches.length !== 1) return null;
  const visibleTarget = matches[0].innerText.trim();
  let panel = matches[0].parentElement;
  // The engine approval card renders a scope span and both actions in the same card.
  // Never click a sandbox-policy panel: it uses a different request/receipt protocol.
  while (panel && panel !== document.body) {
    const decisions = [...panel.querySelectorAll("button")].filter(b => b.getClientRects().length).map(b => b.innerText.trim());
    if (decisions.includes("允许一次") && decisions.includes("拒绝")) break;
    panel = panel.parentElement;
  }
  if (!panel || panel === document.body || panel.querySelector("[data-session-messages]")) return null;
  const buttons = [...panel.querySelectorAll("button")].filter(el => el.getClientRects().length && !el.disabled && el.innerText.trim() === label);
  if (buttons.length !== 1) return null;
  buttons[0].click();
  return {label, visible_target:visibleTarget, clicked_at:Date.now()};
}

export async function maybeApprove(context, sid, turn, messages) {
  const {job, row, readEngine, client, save} = context;
  const evidence = row.scenario_evidence;
  const requests = await readEngine("/permission");
  assert(Array.isArray(requests), "审批申请列表返回格式异常");
  const patterns = allowedPatterns(job);
  const candidates = requests.filter(request => /^per_[\w-]+$/.test(request.id) && request.sessionID !== sid &&
    ["read", "external_directory"].includes(request.permission) && request.patterns?.length &&
    request.patterns.every(value => patterns.includes(normalized(value, job.workspace))));
  if (candidates.length !== 1) return;
  const request = candidates[0];
  const tasks = messages.filter(message => message.info?.parentID === turn.messageID)
    .flatMap(message => message.parts.filter(part => part.type === "tool" && part.tool === "task")
      .map(part => ({stepId:message.info.id, callId:part.callID, childId:part.state?.metadata?.sessionId})));
  const children = await readEngine("/session/" + encodeURIComponent(sid) + "/children");
  if (!Array.isArray(children) || !children.some(child => child.id === request.sessionID && child.parentID === sid)) return;
  const task = tasks.find(item => item.childId === request.sessionID);
  // An isolated fresh parent with one task/child can expose the child ID in task metadata only after completion.
  if (!task && !(tasks.length === 1 && children.length === 1 && !tasks[0].childId)) return;
  const childPath = "/session/" + encodeURIComponent(request.sessionID) + "/message";
  const reads = childReads(await readEngine(childPath), job);
  const joined = reads.filter(item => !request.tool || (item.callID === request.tool.callID && item.messageID === request.tool.messageID));
  if (joined.length !== 1) return;
  const trace = {request_id:request.id, type:request.permission, patterns:request.patterns,
    child_session_id:request.sessionID, parent_session_id:sid, parent_message_id:turn.messageID,
    task_call_id:(task ?? tasks[0]).callId, parent_assistant_message_id:(task ?? tasks[0]).stepId,
    read:joined[0]};
  if (evidence.pending_approval?.request_id !== request.id) {
    evidence.pending_approval = {...trace, observed_at:Date.now()};
    await save();
  }
  const label = job.scenario_id === "permission" ? "允许一次" : "拒绝";
  const targets = [...new Set([...request.patterns, request.patterns.join(", ")])];
  const expression = "(" + clickMatchingPanel.toString() + ")(" + [targets, label, sid].map(arg => JSON.stringify(arg)).join(",") + ")";
  const clicked = await evaluate(client, expression, {timeoutMs:5000});
  if (clicked) {
    evidence.approval = {...trace, ...clicked};
    await save();
  }
}

export async function verifyApproval(context) {
  const {job, row, network, readEngine, save} = context;
  const approval = row.scenario_evidence.approval;
  assert(approval, "该轮未同时取得匹配的子会话审批申请与真实按钮点击");
  const expected = job.scenario_id === "permission" ? "once" : "reject";
  const reply = network.find(n => n.method === "POST" && n.path.endsWith("/permission/" + approval.request_id + "/reply") &&
    n.permission_reply === expected && n.started_at >= approval.clicked_at - 1000);
  approval.http_reply = reply ? {...reply} : null;
  const messages = await readEngine("/session/" + encodeURIComponent(approval.child_session_id) + "/message");
  const reads = childReads(messages, job);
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
