import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { readEngineForPoll } from "./dev-observation.mjs";
import { evaluate, isCdpUnavailable } from "./lib-cdp.mjs";
import { errorDetail } from "./storage.mjs";
import { validateApprovalFixture } from "./approval-fixture.mjs";
import { isFixtureOutputRead } from "./approval-output-check.mjs";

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
  const document = job.approval_tool === "read_document";
  return messages.filter(message => message.info?.sessionID === sessionId).flatMap(message => (message.parts ?? [])
    .filter(part => part.type === "tool" && (document
      ? part.tool === "read_document" && typeof part.state?.input?.file_path === "string" &&
        path.isAbsolute(part.state.input.file_path) &&
        normalized(part.state.input.file_path,directory) === normalized(job.approval_file,job.workspace)
      : part.tool === "read" && normalized(part.state?.input?.filePath, directory) === normalized(job.approval_file, job.workspace)))
    .map(part => ({tool:part.tool, messageID:message.info?.id, callID:part.callID, partID:part.id, status:part.state?.status,
      error:part.state?.status === "error" ? String(part.state.error).slice(0,600) : undefined,
      contains_code:String(part.state?.output ?? "").includes("PERM-7653")})));
}

function matchesFixtureRequest(request, job, directory) {
  if (!Array.isArray(request.patterns) || !request.patterns.length) return false;
  if (job.approval_tool === "read_document") {
    const pattern=request.patterns[0];
    return request.permission === "read" && request.patterns.length === 1 &&
      typeof pattern==="string" && path.isAbsolute(pattern) &&
      normalized(pattern,directory)===normalized(job.approval_file,job.workspace) &&
      request.tool?.messageID && request.tool.callID;
  }
  const patterns = allowedPatterns(job);
  return ["read", "external_directory"].includes(request.permission) &&
    request.patterns.every(value => patterns.includes(normalized(value, directory)));
}

function childTools(messages, sessionId) {
  return messages.filter(message=>message.info?.sessionID===sessionId)
    .flatMap(message=>message.parts??[]).filter(part=>part.type==="tool").map(part=>part.tool);
}

function clickMatchingPanel(route, requestId, label, patterns, userId) {
  if (location.hash.split("?")[0] !== route) return {status:"wrong-route"};
  const visible = el => el.getClientRects().length && !el.closest('[aria-hidden="true"]');
  if (userId) {
    const users = [...document.querySelectorAll('[data-session-messages="true"] [data-message-role="user"][data-message-id]')].filter(visible);
    if (users.at(-1)?.dataset.messageId !== userId) return {status:"wrong-user-turn"};
  }
  const normalize = value => value.replaceAll("\\","/").toLowerCase();
  const excluded = '[data-testid="sandbox-approval-panel"],[data-session-messages]';
  const cards = [...document.querySelectorAll('[data-permission-request-id]')].filter(card =>
    visible(card) && !card.closest(excluded));
  let card, scopedCheck = true;
  if (cards.length) {
    const matching = cards.filter(c => c.getAttribute("data-permission-request-id") === requestId);
    if (matching.length !== 1) return {status:matching.length ? "ambiguous-request-id" : "other-request"};
    card = matching[0];
  } else {
    // Newer builds may omit data-permission-request-id; require an unambiguous card outside
    // chat/sandbox containing both standard approval buttons and the exact pending target span.
    const targetSet = new Set(patterns.map(value => normalize(String(value ?? "").trim())).filter(Boolean));
    if (!targetSet.size) return {status:"request-id-unavailable"};
    const matchedCards = new Set();
    for (const span of document.querySelectorAll("span")) {
      if (!visible(span) || span.children?.length || span.closest(excluded)) continue;
      if (!targetSet.has(normalize(String(span.innerText ?? "").trim()))) continue;
      let cur = span.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.closest?.(excluded)) { cur = null; break; }
        const btns = [...(cur.querySelectorAll?.("button") ?? [])].filter(b => visible(b));
        const hasAllow = btns.some(b => String(b.innerText ?? "").trim() === "允许一次");
        const hasDeny = btns.some(b => String(b.innerText ?? "").trim() === "拒绝");
        if (hasAllow && hasDeny) { matchedCards.add(cur); break; }
        cur = cur.parentElement;
      }
    }
    if (matchedCards.size !== 1) return {status:matchedCards.size > 1 ? "ambiguous-request-id" : "request-id-unavailable"};
    card = [...matchedCards][0];
    scopedCheck = false;
  }
  const buttons = [...card.querySelectorAll("button")].filter(button =>
    visible(button) && !button.disabled && button.innerText.trim() === label &&
    (!scopedCheck || button.closest('[data-permission-request-id]') === card));
  if (buttons.length !== 1) return {status:"action-unavailable"};
  const visibleTarget = [...card.querySelectorAll("span")].find(el =>
    visible(el) && !el.children?.length && patterns.some(value => normalize(value) === normalize(el.innerText.trim())));
  const clickedAt = Date.now();
  buttons[0].click();
  return {status:"clicked", label, visible_target:visibleTarget?.innerText.trim() ?? null, clicked_at:clickedAt,
    ...(scopedCheck ? {} : {match_mode:"pattern-fallback"})};
}

export async function maybeApprove(context, sid, turn, messages) {
  const {job, row, readEngine, client, save, signal, ws} = context;
  const evidence = row.scenario_evidence;
  if (evidence.approval || evidence.approval_attempt?.status === "unconfirmed") return;
  // The original turn and delegation identify the child directory whose instance owns the pending request.
  const tasks = messages.filter(message => message.info?.sessionID === sid && message.info.parentID === turn.messageID)
    .flatMap(message => message.parts.filter(part => part.type === "tool" && (part.tool === "task" || part.tool === "subagent"))
      .map(part => ({stepId:message.info.id,callId:part.callID,childId:part.state?.metadata?.sessionId??part.state?.metadata?.sessionID})))
    .filter(task => task.stepId && task.callId);
  if (!tasks.length) return;
  const read = route => readEngineForPoll(readEngine,route,signal,turn,save);
  const children = (await read("/session/" + encodeURIComponent(sid) + "/children"))?.data;
  if (!Array.isArray(children)) return;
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
        matchesFixtureRequest(request,job,directory)) {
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
  if (job.approval_tool === "read_document" && (!["running","pending"].includes(joined[0].status) ||
    childTools(observed.data,request.sessionID).length !== 1)) return;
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
  // Recheck immediately before the decision, not only before sending the prompt.
  if (job.approval_tool === "read_document") await validateApprovalFixture(job);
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
  assert(approval, row.scenario_evidence.pending_approval
    ? "已匹配子会话审批申请，未确认原卡片按钮点击"
    : "未观察到匹配的子会话普通审批申请，不能判定允许或拒绝生效");
  const expected = job.scenario_id === "permission" ? "once" : "reject";
  const path = "/workspace/" + encodeURIComponent(ws.id) + "/mobilecoder/permission/" + encodeURIComponent(approval.request_id) + "/reply";
  const attempts = network.filter(n => n.method === "POST" && n.workspaceId === ws.id && n.path === path &&
    n.started_at >= approval.clicked_at);
  const replies = attempts.filter(n => n.request_id && n.http_status >= 200 && n.http_status < 300);
  const reply = replies.length === 1 && replies[0].permission_reply === expected ? replies[0] : null;
  approval.http_reply = reply ? {...reply} : null;
  if (!reply) approval.http_attempts = attempts.map(n => ({request_id:n.request_id,http_status:n.http_status}));
  const childPath = "/session/" + encodeURIComponent(approval.child_session_id) + "/message";
  const messages = await readEngine(approval.child_directory ? inDirectory(childPath,approval.child_directory) : childPath);
  const reads = childReads(messages,job,approval.child_session_id,approval.child_directory??job.workspace);
  approval.final_reads = reads;
  approval.final_tools = childTools(messages,approval.child_session_id);
  await save();
  assert(reply?.http_status >= 200 && reply.http_status < 300, "缺少本次匹配审批 ID 和选项的成功 HTTP 回执");
  if (job.approval_tool === "read_document") {
    assert(approval.final_tools.length===1 && reads.length===1, "审批子任务必须只通过 read_document 读取一次指定的 QA 文档");
  }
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

const fileScopePermissions = new Set(["read", "edit", "write", "external_directory", "glob", "grep", "list"]);
const unsafeShellPattern = /(?:^|[;&|]\s*)(?:rm\s+-[a-z]*r[a-z]*f?\s+\/(?:\s|$)|format\s+[a-z]:|shutdown\b|del\s+\/[sqf].*[a-z]:\\)/i;

function pathWithinRoots(candidate, cwd, roots) {
  const target = normalized(candidate, cwd);
  if (!target) return false;
  return roots.some(root => target === root || target.startsWith(root + "/"));
}

function isPreauthorizedPattern(permission, pattern, cwd, roots) {
  if (typeof pattern !== "string" || !pattern.trim()) return false;
  if (fileScopePermissions.has(permission)) return pathWithinRoots(pattern, cwd, roots);
  if (permission === "bash" || permission === "shell") return !unsafeShellPattern.test(pattern);
  return permission === "skill" || permission === "todowrite" || permission === "webfetch";
}

export async function maybeAssistStalledApproval(context, sid, turn, pending, autoReplyAttempts = []) {
  const { job, ws, client, readEngine, save, signal, approvalAssist } = context;
  const late = context.lateApproval;
  const refuse = reason => {
    if (late) late.reason = reason;
    else turn.approval_assist_refusal={requestId:pending?.requestId,reason};
    return null;
  };
  if (!approvalAssist || pending?.kind === 'sandbox' || job.permission_mode !== "full" || ["permission", "permission-deny"].includes(job.scenario_id)) {
    return null;
  }
  const requestId = pending?.requestId;
  if (!requestId || !/^(?:per|prm)_[\w-]+$/.test(requestId)) return null;
  const existing = (turn.approval_assists ?? []).find(item => item.requestId === requestId);
  if (existing) return null;

  const autoFailed = autoReplyAttempts.some(a => a.canceled || (a.httpStatus && a.httpStatus >= 400) || a.error);
  if(autoReplyAttempts.some(a=>a.decision && a.decision!=='once' || a.httpStatus>=200 && a.httpStatus<300))return refuse('approval-already-decided');
  if(late && !autoFailed)return refuse('auto-failure-unconfirmed');
  const delayMs = Number.isFinite(job.approval_assist_delay_ms) && job.approval_assist_delay_ms >= 0
    ? job.approval_assist_delay_ms : 10_000;
  if (!autoFailed && !(Number.isFinite(pending.elapsedMs) && pending.elapsedMs >= delayMs)) return null;

  const read = route => readEngineForPoll(readEngine, route, signal, turn, save);
  const sessionInfo = (await read("/session/" + encodeURIComponent(sid)))?.data;
  const sessionDir = await ownedApprovalDirectory(ws.path ?? job.workspace, sessionInfo?.directory ?? ws.path ?? job.workspace);
  if (!sessionDir || sessionInfo?.id!==sid || !sessionInfo.directory) return refuse('session-directory-unverified');
  const listRoute = sessionDir ? inDirectory("/permission", sessionDir) : "/permission";
  const pendingList = (await read(listRoute))?.data;
  if (!Array.isArray(pendingList)) return null;
  const request = pendingList.find(item => item?.id === requestId && item.sessionID === sid);
  if (!request) return null;
  if(!request.tool?.callID || !request.tool.messageID || pendingList.filter(p=>p?.sessionID===sid).length!==1)
    return refuse('ambiguous-approval-tool');

  const messages = (await read("/session/" + encodeURIComponent(sid) + "/message"))?.data;
  if (!Array.isArray(messages)) return null;
  if(late && messages.findLast(m=>m.info?.role==='user' && m.info.sessionID===sid)?.info.id!==turn.messageID)
    return refuse('latest-user-mismatch');
  const assistantParts = messages
    .filter(m => m.info?.role === "assistant" && m.info.sessionID === sid && m.info.parentID === turn.messageID)
    .flatMap(m => (m.parts ?? []).filter(p => p.type === "tool").map(p => ({ messageID: m.info.id, part: p })));
  const matches = assistantParts.filter(({ messageID, part }) =>
    part.callID === request.tool.callID && messageID === request.tool.messageID);
  if(matches.length!==1 || matches[0].part.state?.status!=='running')return refuse('original-tool-not-running');
  const matched=matches[0].part;
  const matchedTool=matched.tool;

  const allowedRoots = [ws.path, job.workspace, job.input_dir, job.output_dir]
    .map(root => normalized(root, job.workspace))
    .filter(Boolean);
  const cwd = sessionDir ?? ws.path ?? job.workspace;
  const patterns = Array.isArray(request.patterns) ? request.patterns : [];
  if(!patterns.length || !patterns.every(p=>typeof p==='string') || !patterns.some(p=>p.trim()))return refuse('empty-approval-scope');
  const shell=['bash','shell'].includes(request.permission);
  const fragmented=patterns.some(p=>!p.trim());
  const requireBoundRead=shell && (late || fragmented);
  if (requireBoundRead && (!autoFailed || !['bash','shell'].includes(matchedTool) ||
      !await isFixtureOutputRead(job,matched.state.input))) return refuse('shell-outside-fixture-read');
  if (late && !shell && !fileScopePermissions.has(request.permission)) return refuse('unsupported-late-permission');
  if (!patterns.every(p => (requireBoundRead && !p.trim()) || isPreauthorizedPattern(request.permission, p, cwd, allowedRoots))) {
    return refuse('pattern-outside-fixture');
  }

  const route = "#/workspace/" + encodeURIComponent(ws.id) + "/session/" + encodeURIComponent(sid);
  const targets = [...new Set([...patterns, patterns.join(", ")])];
  const expression = "(" + clickMatchingPanel.toString() + ")(" +
    [route, request.id, "允许一次", targets,turn.messageID].map(arg => JSON.stringify(arg)).join(",") + ")";
  const record = {
    requestId: request.id,
    permission: request.permission ?? null,
    tool: matchedTool,
    patterns,
    sessionId: sid,
    toolCallId: request.tool?.callID ?? null,
    triggerReason: autoFailed ? "自动审批请求失败/取消" : "审批卡片挂起超时",
    autoReplyAttempts,
    autoFailedObserved: autoFailed,
    elapsedBeforeAssistMs: pending.elapsedMs ?? null,
    startedAt: Date.now(),
    clickStatus: "pending",
    phase: late ? 'late-settlement' : 'running',
    ...(requireBoundRead ? {scopeProof:'verified-output-read'} : {}),
  };
  (turn.approval_assists ??= []).push(record);
  await save();

  let result;
  try {
    const click=()=>evaluate(client, expression, { timeoutMs: 5000, signal });
    result = await (context.interact ? context.interact(click) : click());
  } catch (error) {
    if (!isCdpUnavailable(error) && !signal.aborted) throw error;
    record.clickStatus = "unconfirmed";
    record.error = errorDetail(error);
    await save();
    signal.throwIfAborted();
    return { assisted: false, requestId: request.id, clickStatus: "unconfirmed" };
  }
  record.clickStatus = result?.status ?? "request-id-unavailable";
  if (result?.status === "clicked") {
    record.clickedAt = result.clicked_at;
    record.label = result.label;
    record.visibleTarget = result.visible_target ?? null;
  }
  await save();
  return { assisted: result?.status === "clicked", requestId: request.id, clickStatus: record.clickStatus };
}
