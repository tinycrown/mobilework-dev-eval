import { randomInt } from "node:crypto";
import { closeSync, createReadStream, fstatSync, mkdirSync, openSync, readSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { createTraceIndex } from "./trace-index.mjs";
import { findAcceptedPromptRequest, validOperationId } from "./submission-receipt.mjs";

const limitPending = 2400;
const latencySampleLimit = 500;
const maxLine = 1024 * 1024;
const aliasGroups = {
  caseExecutionId: ["caseExecutionId", "run_id", "testRunId"],
  workspaceId: ["workspaceId", "workspace_id", "workspace.id"],
  sessionId: ["sessionId", "session_id", "session.id", "childSessionId", "owner_sessionId"],
  messageId: ["messageID", "msgId", "message_id", "message.id", "assistant_message_id", "userMessageID", "parentMessageID"],
  operationId: ["operationId", "operation_id", "operation.id"],
  modelCallId: ["modelCallId", "model_call_id"],
  callId: ["callId", "call_id", "tool_call_id", "tool.call.id"],
  partId: ["partId", "part_id"],
  permissionId: ["permissionId", "permission_id", "per_id"],
  questionId: ["questionId", "question_id"],
  traceId: ["traceId", "trace_id"],
  upstreamTraceId: ["xTraceId"],
  apiTraceId: ["apiTraceId"],
  spanId: ["spanId", "span_id"],
  httpRequestId: ["requestId", "request_id", "request.id"],
};
const aliases = new Map(Object.entries(aliasGroups).flatMap(([canonical, keys]) =>
  keys.map(key => [key.toLowerCase(), canonical])));
const safeId = value => typeof value === "string" && /^[\w.:-]{1,160}$/.test(value) ? value : undefined;
const safeNumber = value => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const safeName = value => typeof value === "string" && /^[a-zA-Z][\w.:-]{0,75}$/.test(value) ? value : undefined;
const iso = () => new Date().toISOString();
function latency(end, start) {
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}
function tokens(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  return { input: safeNumber(usage.input), output: safeNumber(usage.output),
    reasoning: safeNumber(usage.reasoning), total: safeNumber(usage.total),
    cacheRead: safeNumber(usage.cache?.read), cacheWrite: safeNumber(usage.cache?.write) };
}

// Only inspect ID-bearing envelopes. Never traverse prompts, message bodies, auth headers or tool arguments.
const containers = new Set(["meta", "metadata", "attrs", "attributes", "properties", "info", "event", "part",
  "data", "payload", "context", "resource", "detail", "record", "body", "state", "span", "trace", "params"]);
function identifiers(record, depth = 0, out = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record) || depth > 6) return out;
  for (const [key, val] of Object.entries(record)) {
    const name = aliases.get(key.toLowerCase());
    if (name && safeId(val) && !(name in out)) out[name] = val;
    else if (containers.has(key)) identifiers(val, depth + 1, out);
  }
  return out;
}

function headers(value) {
  const fields = new Map(Object.entries(value ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const ids = {};
  for (const [key, name] of [["x-mw-operation-id", "operationId"], ["x-request-id", "httpRequestId"],
    ["x-mw-request-id", "httpRequestId"], ["x-mw-session-id", "sessionId"]]) {
    if (safeId(fields.get(key))) ids[name] = fields.get(key);
  }
  const w3c = /^\w{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(fields.get("traceparent") ?? "");
  if (w3c) ids.traceId = w3c[1].toLowerCase();
  return ids;
}

function backendIds(source, row) {
  const ids = identifiers(row);
  // Product's engine registry writes abbreviated keys; r is the root user message ID.
  if (source === "engine-trace-registry.ndjson" && row && typeof row === "object") {
    if (safeId(row.s)) ids.sessionId = row.s;
    if (safeId(row.r)) ids.messageId = row.r;
    const tp = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(row.tp ?? "");
    if (tp) Object.assign(ids, { traceId: tp[1].toLowerCase(), spanId: tp[2].toLowerCase() });
  }
  return ids;
}

const routeWords = new Set(("api workspace workspaces mobilecoder session sessions message messages part event events " +
  "global permission reply prompt prompt_async status abort inbox file files content artifact artifacts agent agents " +
  "tool tools run skills memory model health config command summarize list experimental " +
  "deliverables-summary provider mcp sandbox snapshot run-recovery stop children activity stream " +
  "approval approvals approve reject question project vcs path exec auth").split(" "));
// New API names are only safe at known positions. For example, GET .../artifacts/resolve
// downloads an artifact named "resolve", while POST .../artifacts/resolve is the resolver.
const staticRoutes = new Set([
  "/venusguard/api/v1/host/stream", "/asset/api/v1/out/manager/register",
  "/runtime-config/skills/application", "/knowledge/list", "/blueprint/mcp",
  "/engine/runtime", "/ai-label/jobs", "/capabilities",
]);
function routeLabel(parts, method) {
  const literal = "/" + parts.join("/");
  if (staticRoutes.has(literal)) return literal;
  const labels = parts.map(p => routeWords.has(p) ? p : ":id");
  const [root, second, resource, action] = parts;
  if (root === "workspaces" && second) {
    labels[1] = ":id";
    if (parts.length === 2 && method === "POST" &&
        ["local", "remote", "register", "bootstrap", "default-storage", "automation"].includes(second)) labels[1] = second;
    if (parts.length === 3 && ["activate", "prepare", "remote", "display-name", "default"].includes(resource))
      labels[2] = resource;
  }
  if (root === "workspace" && second) {
    labels[1] = ":id";
    if (resource === "artifacts" && action) {
      labels[3] = parts.length === 4 && method === "POST" && ["resolve", "register"].includes(action) ? action : ":id";
    }
    if (resource === "inbox" && action) labels[3] = ":id";
    if (resource === "sessions" && action) {
      labels[3] = ":id";
      if (parts.length === 5 && parts[4] === "context-usage") labels[4] = "context-usage";
    }
    if (resource === "files" && parts.length === 4 &&
        ["resolve-path", "preview-base", "stat", "raw", "pdf-preview"].includes(action)) labels[3] = action;
    if (resource === "runtime-config" || resource === "runtime-model") labels[2] = resource;
    if (resource === "mobilecoder") {
      if (action === "skill") labels[3] = "skill";
      if (action === "sandbox" && parts[4] === "policy") labels[4] = "policy";
      if (action === "sandbox" && parts[4] === "session" && parts[5]) {
        labels[5] = ":id";
        if (parts[7] && ["approval", "approvals"].includes(parts[6])) labels[7] = ":id";
      }
      if (["permission", "question", "session"].includes(action) && parts[4] &&
          !(action === "session" && parts.length === 5 && parts[4] === "status")) labels[4] = ":id";
      if (action === "session" && parts[5] === "message" && parts[6]) labels[6] = ":id";
    }
  }
  return "/" + labels.join("/");
}
function routeMeta(address, method) {
  let url;
  try { url = new URL(address); } catch { return; }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password) return;
  const parts = url.pathname.split("/").filter(Boolean);
  if (!parts.some(p => routeWords.has(p)) && !staticRoutes.has(url.pathname)) return;
  const ids = {};
  for (let i = 0; i < parts.length - 1; i++) {
    const v = safeId(parts[i + 1]);
    if (!v) continue;
    if (i === 0 && (parts[i] === "workspace" || (parts[i] === "workspaces" && parts.length === 3))) ids.workspaceId = v;
    if (parts[i] === "session" && v.startsWith("ses_")) ids.sessionId = v;
    if (parts[i] === "message" && v.startsWith("msg_")) ids.messageId = v;
    if (parts[i] === "permission" && v.startsWith("per_")) ids.permissionId = v;
    if (parts[i] === "question" && v.startsWith("que_")) ids.questionId = v;
  }
  const sid = safeId(url.searchParams.get("sessionId"));
  if (sid?.startsWith("ses_")) ids.sessionId ??= sid;
  // Stored paths contain only API vocabulary; query strings and user-provided filenames are omitted.
  if (parts.length === 3 && parts[0] === "workspace" && parts[2] === "deliverables-summary" && ids.workspaceId)
    return { route: "/workspace/:id/deliverables-summary", ids };
  if (parts.length === 6 && parts[0] === "workspace" && parts[2] === "run-recovery" &&
      safeId(parts[3])?.startsWith("ses_") && safeId(parts[4])?.startsWith("msg_") &&
      ["retry-now", "force-retry", "stop"].includes(parts[5])) {
    ids.sessionId = parts[3];
    ids.messageId = parts[4];
    return { route: "/workspace/:id/run-recovery/:id/:id/" + parts[5], ids };
  }
  return { route: routeLabel(parts, method), ids };
}

function diagnostics(values, frames = []) {
  const sample = values.filter(v => typeof v === "string").map(v => v.slice(0, 1200)).join(" ");
  const codes = [...new Set(sample.match(/\b(?:MW\d{6,14}|ERR_[A-Z_]{2,56}|E(?:CONNREFUSED|CONNRESET|TIMEDOUT|PIPE|ACCES|NOENT|PERM|BUSY))\b/g) ?? [])];
  const name = /\b(TypeError|ReferenceError|SyntaxError|RangeError|AbortError|TimeoutError|NetworkError|NotAllowedError)\b/.exec(sample)?.[1];
  const category = /failed to fetch|network.?error|ERR_CONNECTION/i.test(sample) ? "network" :
    /timed?\s*out/i.test(sample) ? "timeout" :
    /cannot read propert(?:y|ies) of (?:undefined|null)/i.test(sample) ? "null-property-access" :
    /is not a function/i.test(sample) ? "not-callable" :
    /unhandled.*promise/i.test(sample) ? "unhandled-promise" : undefined;
  const stack = frames.slice(0, 4).map(f => {
    let script;
    try {
      const leaf = path.posix.basename(new URL(f.url).pathname);
      if (/^[\w.-]{1,90}\.(?:js|jsx|mjs|ts|tsx)$/i.test(leaf)) script = leaf;
    } catch { /* bundler/anonymous frame */ }
    return { script, line0: safeNumber(f.lineNumber), column0: safeNumber(f.columnNumber) };
  });
  return { codes, name, category, stack };
}

function initialOffset(file) {
  try {
    const fd = openSync(file, "r");
    try {
      const s = fstatSync(fd);
      if (!s.isFile()) return { problem: "not-a-file" };
      const byte = Buffer.alloc(1);
      if (s.size) readSync(fd, byte, 0, 1, s.size - 1);
      return { dev: s.dev, inode: s.ino, offset: s.size, partial: s.size > 0 && byte[0] !== 10 };
    } finally { closeSync(fd); }
  } catch (e) { return e.code === "ENOENT" ? { missing: true } : { problem: e.code ?? "stat-error" }; }
}

async function readAddedLines(fd, start, end, partial, consume) {
  if (end <= start) return { tooLong: 0, partial: false };
  let chunks = [], length = 0, discard = partial, tooLong = 0;
  for await (const block of createReadStream(null, { fd, autoClose: false, start, end: end - 1 })) {
    let pos = 0;
    while (pos < block.length) {
      const lf = block.indexOf(10, pos);
      const item = block.subarray(pos, lf < 0 ? block.length : lf);
      if (!discard) {
        length += item.length;
        if (length > maxLine) { discard = true; tooLong++; chunks = []; }
        else chunks.push(item);
      }
      if (lf < 0) break;
      if (!discard && length) consume(Buffer.concat(chunks, length).toString("utf8"));
      chunks = []; length = 0; discard = false; pos = lf + 1;
    }
  }
  return { tooLong, partial: length > 0 || discard };
}

export function createCollector(runDir, { logFiles = [], productTraceFiles = [], latencySampleIndex = randomInt } = {}) {
  mkdirSync(runDir, { recursive: true });
  const fds = new Map();
  const initial = [...new Set(logFiles)].map((file,i) => ({ file, index:i+1, cursor: initialOffset(file) }));
  const traceIndex = createTraceIndex(runDir);
  const owners = new Map(), requests = new Map(), known = new Map();
  const productRegistries = new Set(productTraceFiles.map(file => path.resolve(file)));
  const turnTraceRecords = new Map();
  let active = null, sequence = 0, pending = [], closed = false;
  const requestOutcomes = { httpFailures: 0, networkFailures: 0, canceled: 0, canceledAfter204: 0 };
  const countedRequests = new Set();
  const stats = { started: iso(), events: {}, cases: {}, requestOutcomes, observedErrors: 0, pendingDropped: 0,
    unmatched: 0, ambiguous: 0, observerErrors: 0, writeErrors: 0, openRequestsAtClose: 0, backend: [] };
  const openWorkspaceSse = new Set();
  const summaryWorkspaces = new Set();
  const summaryRequests = { get:0, options:0 };
  let workspaceListGets = 0;
  const ignoredWorkspaces = new Set();
  const bgRequests = new Map();
  let workspaceInventory = null;
  const routeLatencies = new Map();
  const health = { totalRequests: 0, optionsRequests: 0, maxConcurrentWorkspaceSSE: 0,
    http409Count: 0, errAbortedCount: 0, errAbortedAfterPrompt204Count: 0,
    errInsufficientResourcesCount: 0, mwErrorCodes: {},
    backgroundTraffic: { requests: 0, http409Count: 0, errAbortedCount: 0 } };
  function isStreamRoute(route) {
    return route === "/workspace/:id/mobilecoder/event" || route === "/activity/stream" ||
      route === "/venusguard/api/v1/host/stream" || route.endsWith("/event-stream");
  }
  function recordNetworkFailure(request, codes) {
    if (codes.includes("ERR_ABORTED")) {
      health.errAbortedCount++;
      if (request.method === "POST" && request.route === "/workspace/:id/mobilecoder/session/:id/prompt_async" &&
          request.httpStatus === 204) health.errAbortedAfterPrompt204Count++;
    }
    if (codes.includes("ERR_INSUFFICIENT_RESOURCES")) health.errInsufficientResourcesCount++;
  }
  function isBackgroundWorkspaceTraffic(rm, ids) {
    if (!ids.workspaceId || match(ids, true)) return false;
    if (ignoredWorkspaces.has(ids.workspaceId)) return true;
    return rm.route === "/workspace/:id/deliverables-summary";
  }
  function noteExistingWorkspaces(inventory) {
    if (!inventory || typeof inventory !== "object") return;
    for (const id of inventory.existingIds ?? []) {
      if (safeId(id) && !owners.has("workspaceId/" + id)) ignoredWorkspaces.add(id);
    }
    workspaceInventory = {
      total: safeNumber(inventory.total) ?? 0,
      qaCount: safeNumber(inventory.qaCount) ?? 0,
    };
  }
  function recordRouteLatency(method, route, elapsedMs) {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || isStreamRoute(route)) return;
    const key = method + " " + route;
    let entry = routeLatencies.get(key);
    if (!entry) { entry = { count: 0, maxMs: 0, samples: [] }; routeLatencies.set(key, entry); }
    entry.count++;
    entry.maxMs = Math.max(entry.maxMs, elapsedMs);
    if (entry.samples.length < latencySampleLimit) {
      entry.samples.push(elapsedMs);
    } else {
      // Algorithm R: after n timings each has probability 500/n of occupying a slot.
      // The count and maximum above always describe all timed responses.
      const slot = latencySampleIndex(entry.count);
      if (slot < latencySampleLimit) entry.samples[slot] = elapsedMs;
    }
  }
  function percentile(sorted, fraction) {
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))] ?? null;
  }
  function buildNetworkHealth() {
    const routes = [...routeLatencies.entries()].map(([route, { samples, count, maxMs }]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      return { route, count, sampleCount: sorted.length, p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95), maxMs };
    });
    const slowestRoutes = routes.sort((a, b) => (b.p50Ms ?? 0) - (a.p50Ms ?? 0)).slice(0, 10);
    return {
      totalRequests: health.totalRequests,
      optionsRequests: health.optionsRequests,
      optionsRatioPct: health.totalRequests ? Number((health.optionsRequests / health.totalRequests * 100).toFixed(1)) : 0,
      currentOpenWorkspaceSSE: openWorkspaceSse.size,
      deliverablesSummary: { ...summaryRequests, workspaceCount:summaryWorkspaces.size },
      workspaceList: { get: workspaceListGets, ...routes.find(r => r.route === "GET /workspaces") },
      backgroundTraffic: { ...health.backgroundTraffic },
      ...(workspaceInventory ? { existingWorkspaces: workspaceInventory } : {}),
      maxConcurrentWorkspaceSSE: health.maxConcurrentWorkspaceSSE,
      http409Count: health.http409Count,
      errAbortedCount: health.errAbortedCount,
      errAbortedAfterPrompt204Count: health.errAbortedAfterPrompt204Count,
      errInsufficientResourcesCount: health.errInsufficientResourcesCount,
      mwErrorCodes: { ...health.mwErrorCodes },
      slowestRoutes,
    };
  }
  function snapshotHealth() {
    return {
      openWorkspaceSSE: openWorkspaceSse.size,
      openRequests: requests.size,
      totalRequests: health.totalRequests,
      optionsRequests: health.optionsRequests,
      http409Count: health.http409Count,
      errAbortedCount: health.errAbortedCount,
      errAbortedAfterPrompt204Count: health.errAbortedAfterPrompt204Count,
      errInsufficientResourcesCount: health.errInsufficientResourcesCount,
    };
  }
  // Count attributed requests only. A response and its subsequent loading event share one outcome.
  function recordOutcome(item) {
    if (item.kind === "renderer-exception" || (item.kind === "backend" && item.httpStatus >= 400)) {
      stats.observedErrors++;
      return;
    }
    if (item.kind !== "request-failed" && !(item.httpStatus >= 400)) return;
    const key = item.caseId + "/" + item.cdpRequestId;
    if (item.cdpRequestId && countedRequests.has(key)) return;
    if (item.cdpRequestId) countedRequests.add(key);
    if (item.httpStatus >= 400) {
      requestOutcomes.httpFailures++;
    } else if (item.canceled || item.codes?.includes("ERR_ABORTED")) {
      requestOutcomes.canceled++;
      if (item.httpStatus === 204) requestOutcomes.canceledAfter204++;
      return;
    } else {
      requestOutcomes.networkFailures++;
    }
    stats.observedErrors++;
  }
  function write(file, item) {
    try {
      if (!fds.has(file)) fds.set(file, openSync(path.join(runDir, file), "a", 0o600));
      writeSync(fds.get(file), JSON.stringify({ seq: ++sequence, at: iso(), ...item }) + "\n");
      traceIndex.observe(file,sequence,item);
      stats.events[item.kind] = (stats.events[item.kind] ?? 0) + 1;
      if (item.caseId) stats.cases[item.caseId] = (stats.cases[item.caseId] ?? 0) + 1;
      recordOutcome(item);
      return sequence;
    } catch { stats.writeErrors++; }
  }
  function register(caseId, ids) {
    for (const [name, value] of Object.entries(ids)) {
      if (!safeId(value)) continue;
      if (name === "workspaceId") ignoredWorkspaces.delete(value);
      const k = name + "/" + value;
      if (!owners.has(k)) owners.set(k, new Set());
      owners.get(k).add(caseId);
    }
  }
  function match(ids, useWorkspace) {
    const found = new Set();
    for (const [name, value] of Object.entries(ids)) {
      if (name === "workspaceId") continue;
      const group = owners.get(name + "/" + value);
      if (group?.size === 1) found.add([...group][0]);
    }
    if (found.size > 1) return false;
    if (found.size === 1) return [...found][0];
    const group = useWorkspace && owners.get("workspaceId/" + ids.workspaceId);
    return group?.size === 1 ? [...group][0] : undefined;
  }
  function handle(item, queue = true) {
    const caseId = match(item.ids, true);
    if (caseId === false) { stats.ambiguous++; return true; }
    if (caseId) {
      // A request on a proven test workspace may identify its newly created session/operation.
      register(caseId, item.ids);
      write("events.ndjson", { ...item, caseId, attribution: "id" });
      return true;
    }
    if (queue && active && Object.keys(item.ids).length) {
      if (pending.length >= limitPending) { pending.shift(); stats.pendingDropped++; }
      pending.push(item);
    }
    return false;
  }
  function flushPending() { pending = pending.filter(item => !handle(item, false)); }
  function changed(key, event) {
    const value = JSON.stringify(event);
    if (known.get(key) !== value) {
      known.set(key, value); write("events.ndjson", event);
    }
  }
  function noteRow(caseId, row) {
    if (closed || !caseId || !row) return;
    register(caseId, identifiers(row));
    for (const check of row.special?.checks ?? []) {
      if(typeof check.label!=='string')continue;
      changed(caseId+'/special/'+check.label,{kind:'scenario-check',caseId,runId:row.run_id,
        label:check.label,status:check.status});
    }
    for (const [i, turn] of (row.turns ?? []).entries()) {
      register(caseId, identifiers(turn));
      for (const message of turn.steps ?? []) register(caseId, { ...identifiers(message), messageId: message.id });
      const turnIndex = safeNumber(turn.index) ?? i + 1;
      const key = caseId + "/" + turnIndex;
      for (const q of turn.question_events ?? []) {
        const ids = {sessionId:safeId(turn.sessionId),messageId:safeId(q.messageID),
          callId:safeId(q.callID),questionId:safeId(q.questionId)};
        register(caseId, ids);
        changed(key + "/question/" + ids.messageId + "/" + ids.callId, {kind:"question-snapshot",
          caseId,turnIndex,ids,status:safeName(q.status),answerStatus:safeName(q.first_option?.status),
          httpStatus:safeNumber(q.first_option?.http_status)});
      }
      changed(key, { kind: "turn-snapshot", caseId, turnIndex, status: safeName(turn.status),
        sessionId: safeId(turn.sessionId) ?? null, userMessageId: safeId(turn.messageID) ?? null,
        assistantMessageId: safeId(turn.assistant_message_id) ?? null, operationId: safeId(turn.operationId) ?? null,
        submittedAt: safeNumber(turn.submitted_at), firstVisibleMs: latency(turn.first_visible_observed_at, turn.submitted_at),
        durationMs: latency(turn.ended_at, turn.started_at), toolCount: turn.tools?.length ?? 0,
        steps: (turn.steps ?? []).map(step => ({ messageId: safeId(step.id), model: safeId(step.model),
          provider: safeId(step.provider), modelCallId:safeId(step.modelCallId), traceId:safeId(step.traceId),
          spanId:safeId(step.spanId), finish: safeName(step.finish), tokens: tokens(step.tokens) })) });
      for (const [n, t] of (turn.tools ?? []).entries()) {
        register(caseId, identifiers(t));
        changed(key + "/tool/" + (safeId(t.callId) ?? n), { kind: "tool-snapshot", caseId, turnIndex,
          ids: identifiers(t), tool: safeName(t.name), status: safeName(t.status), durationMs: latency(t.time?.end, t.time?.start),
          codes: diagnostics([t.error]).codes });
      }
      for (const n of turn.network ?? []) {
        const ids = identifiers(n);
        // The public driver's request_id comes from CDP, not the server HTTP request ID.
        delete ids.httpRequestId;
        if (safeId(n.productRequestId)) ids.httpRequestId = n.productRequestId;
        register(caseId, ids);
      }
    }
    const evidence = row.scenario_evidence;
    if (evidence?.approval) register(caseId, identifiers(evidence.approval));
    for (const s of evidence?.switches ?? []) register(caseId, identifiers(s));
    flushPending();
  }
  function stream(method, p) {
    const raw = p.data ?? p.response?.payloadData;
    if (typeof raw !== "string" || Buffer.byteLength(raw) > maxLine) return;
    let obj; try { obj = JSON.parse(raw); } catch { return; }
    const envelope = obj?.payload ?? obj;
    const ids = identifiers(envelope);
    if (["question.asked","question.replied","question.rejected"].includes(envelope?.type)) {
      const id = safeId(envelope.properties?.requestID ?? envelope.properties?.id);
      if (id?.startsWith("que_")) {
        ids.questionId = id;
        if (ids.httpRequestId === id) delete ids.httpRequestId;
      }
    }
    if (!Object.keys(ids).length) return;
    const event = safeName(envelope?.type) ?? safeName(p.eventName);
    handle({ kind: "stream", transport: method.startsWith("Network.eventSource") ? "sse" : "websocket",
      direction: method === "Network.webSocketFrameSent" ? "sent" : "received",
      cdpRequestId: safeId(p.requestId), event, bytes: Buffer.byteLength(raw), ids, observedAt: iso() });
  }
  function onEvent(method, p = {}) {
    if (closed) return;
    try {
      const observedAt = iso();
      if (method === "DevEval.rendererHealth") {
        write("events.ndjson", { kind: "renderer-health", caseId: active, attribution: "renderer-window",
          documentState: ["loading","interactive","complete"].includes(p.state) ? p.state : undefined,
          login: p.login === true, editor: p.editor === true, workspace: p.workspace === true,
          workspaceService:['ready','waiting','unobserved'].includes(p.workspaceService) ? p.workspaceService : undefined });
      } else if (method === "Network.requestWillBeSent") {
        const r = p.request, rm = routeMeta(r.url, r.method); if (!rm) return;
        health.totalRequests++;
        if (rm.route === "/workspaces" && r.method === "GET") workspaceListGets++;
        if (rm.route === "/workspace/:id/deliverables-summary" && ["GET","OPTIONS"].includes(r.method)) {
          summaryWorkspaces.add(rm.ids.workspaceId);
          if (r.method === "GET") summaryRequests.get++;
          else summaryRequests.options++;
        }
        if (r.method === "OPTIONS") {
          health.optionsRequests++;
          return;
        }
        const prior = requests.get(p.requestId);
        if (prior && p.redirectResponse) handle({ ...prior, kind: "redirect", httpStatus: safeNumber(p.redirectResponse.status), observedAt });
        const ids = { ...rm.ids, ...headers(r.headers) };
        const meta = { route: rm.route, ids, cdpRequestId: safeId(p.requestId),
          method: safeName(r.method), startTick: safeNumber(p.timestamp), observedAt, startedMs: Date.now() };
        if (rm.route === "/workspace/:id/mobilecoder/event") {
          openWorkspaceSse.add(p.requestId);
          if (openWorkspaceSse.size > health.maxConcurrentWorkspaceSSE) {
            health.maxConcurrentWorkspaceSSE = openWorkspaceSse.size;
          }
        }
        if (isBackgroundWorkspaceTraffic(rm, ids)) {
          health.backgroundTraffic.requests++;
          if (bgRequests.size >= 4000) bgRequests.delete(bgRequests.keys().next().value);
          bgRequests.set(p.requestId, { method: meta.method, route: meta.route, startTick: meta.startTick });
          return;
        }
        if (rm.ids.permissionId && rm.route.endsWith("/reply") && r.method === "POST" &&
            typeof r.postData === "string" && r.postData.length < 2048) {
          try {
            const reply = JSON.parse(r.postData).reply;
            if (["once", "reject", "always"].includes(reply)) meta.permissionReply = reply;
          } catch { /* Only record standard, structured decisions. */ }
        }
        if (active || match(ids, true)) {
          if (requests.size >= 4000) {
            const cutoff = Date.now() - 15 * 60_000;
            for (const [reqId, entry] of requests) {
              if (entry.route !== "/workspace/:id/mobilecoder/event" && entry.startedMs < cutoff) {
                requests.delete(reqId);
              }
            }
          }
          if (requests.size >= 4000) { requests.delete(requests.keys().next().value); stats.pendingDropped++; }
          requests.set(p.requestId, meta);
          const { startedMs: _ignored, ...eventMeta } = meta;
          handle({ ...eventMeta, kind: "request", observedAt });
        }
      } else if (["Network.responseReceived", "Network.loadingFailed", "Network.loadingFinished"].includes(method)) {
        if (method !== "Network.responseReceived") openWorkspaceSse.delete(p.requestId);
        const bg = bgRequests.get(p.requestId);
        if (bg) {
          const elapsedMs = Number.isFinite(p.timestamp) && Number.isFinite(bg.startTick)
            ? Math.round((p.timestamp - bg.startTick) * 1000) : undefined;
          if (method === "Network.responseReceived") {
            const st = safeNumber(p.response.status);
            bg.httpStatus = st;
            if (st === 409) { health.http409Count++; health.backgroundTraffic.http409Count++; }
            recordRouteLatency(bg.method ?? "GET", bg.route, elapsedMs);
          } else {
            bgRequests.delete(p.requestId);
            if (method === "Network.loadingFailed") {
              const codes = diagnostics([p.errorText]).codes;
              recordNetworkFailure(bg, codes);
              if (codes.includes("ERR_ABORTED")) health.backgroundTraffic.errAbortedCount++;
            }
          }
          return;
        }
        const meta = requests.get(p.requestId); if (!meta) return;
        const { startedMs: _ignored, ...eventMeta } = meta;
        const elapsedMs = Number.isFinite(p.timestamp) && Number.isFinite(meta.startTick)
          ? Math.round((p.timestamp - meta.startTick) * 1000) : undefined;
        if (method === "Network.responseReceived") {
          Object.assign(meta.ids, headers(p.response.headers));
          meta.httpStatus = safeNumber(p.response.status);
          if (meta.httpStatus === 409) health.http409Count++;
          recordRouteLatency(meta.method ?? "GET", meta.route, elapsedMs);
          handle({ ...eventMeta, httpStatus: meta.httpStatus, kind: "response", elapsedMs, observedAt });
        } else {
          requests.delete(p.requestId);
          const codes = diagnostics([p.errorText]).codes;
          if (method === "Network.loadingFailed") {
            recordNetworkFailure(meta, codes);
          }
          handle({ ...eventMeta, kind: method === "Network.loadingFailed" ? "request-failed" : "request-finished",
            elapsedMs, bytes: safeNumber(p.encodedDataLength), codes,
            canceled: p.canceled === true || undefined, blockedReason: safeName(p.blockedReason), observedAt });
        }
      } else if (["Network.eventSourceMessageReceived","Network.webSocketFrameReceived","Network.webSocketFrameSent"].includes(method)) {
        stream(method, p);
      } else if (method === "Runtime.exceptionThrown" || method === "Runtime.consoleAPICalled" || method === "Log.entryAdded") {
        const e = p.exceptionDetails ?? p.entry ?? p;
        const level = method === "Runtime.exceptionThrown" ? "error" : (e.level ?? p.type);
        if (!["error", "warning", "warn", "assert"].includes(level)) return;
        const details = diagnostics([e.text, e.exception?.description, ...(p.args ?? []).map(a => a.value ?? a.description)],
          (e.stackTrace ?? p.stackTrace)?.callFrames ?? []);
        for (const code of details.codes) {
          if (code === "ERR_INSUFFICIENT_RESOURCES") health.errInsufficientResourcesCount++;
          if (/^MW\d+/.test(code)) health.mwErrorCodes[code] = (health.mwErrorCodes[code] ?? 0) + 1;
        }
        write("events.ndjson", { kind: method === "Runtime.exceptionThrown" ? "renderer-exception" : "renderer-console",
          level, ...details, caseId: active, attribution: "renderer-window" });
      } else if (["Inspector.detached", "Inspector.targetCrashed", "Page.frameDetached", "Page.domContentEventFired",
        "Page.loadEventFired", "Runtime.executionContextsCleared"].includes(method)) {
        write("events.ndjson", { kind: "renderer-lifecycle", event: method, reason: safeName(p.reason),
          caseId: active, attribution: "renderer-window" });
      }
    } catch { stats.observerErrors++; }
  }
  function setCase(caseId, scope = {}) {
    if (closed) return;
    if (active) write("events.ndjson", { kind: "case-end", caseId: active });
    active = caseId ?? null;
    if (active) {
      traceIndex.startCase(active);
      register(active, identifiers(scope ?? {}));
      write("events.ndjson", { kind: "case-start", caseId: active });
      flushPending();
    }
  }
  async function close() {
    if (closed) return stats;
    setCase(null); flushPending(); closed = true;
    stats.unmatched = pending.length; stats.openRequestsAtClose = requests.size;
    // Both product registries can contribute join keys needed by subsequent optional sources.
    const ordered = [...initial].sort((a,b) =>
      Number(!/^(engine|model)-trace-registry\.ndjson$/.test(path.basename(a.file))) -
      Number(!/^(engine|model)-trace-registry\.ndjson$/.test(path.basename(b.file))));
    for (const { file, cursor, index } of ordered) {
      const src = { index, source: path.basename(file), scanned: 0, matched: 0, invalid: 0 };
      stats.backend.push(src);
      if (cursor.problem) { src.problem = cursor.problem; continue; }
      let fd;
      try {
        fd = openSync(file, "r");
        const st = fstatSync(fd);
        if (!st.isFile()) { src.problem = "not-a-file"; continue; }
        let readStart = cursor.offset ?? 0;
        let readPartial = cursor.partial;
        if (!cursor.missing && (st.dev !== cursor.dev || st.ino !== cursor.inode || st.size < cursor.offset)) {
          if (productRegistries.has(path.resolve(file)) && st.size < cursor.offset) {
            src.truncatedReset = true;
            readStart = 0;
            readPartial = false;
          } else {
            src.problem = "source-rotated-or-truncated"; continue;
          }
        }
        const end = st.size;
        const truncated = await readAddedLines(fd, readStart, end, readPartial, line => {
          src.scanned++;
          let row; try { row = JSON.parse(line); } catch { src.invalid++; return; }
          const ids = backendIds(src.source, row);
          const caseId = match(ids, false); if (!caseId) return;
          // Later stages may only carry the operation/trace/model call ID introduced by this record.
          const { workspaceId, ...related } = ids;
          register(caseId, related);
          src.matched++;
          const sourceTime = row?.at ?? row?.ts ?? row?.timestamp;
          const when = typeof sourceTime === "number" ? safeNumber(sourceTime) :
            typeof sourceTime === "string" && /^\d{4}-\d\d-\d\dT[0-9:.+Z-]{8,32}$/.test(sourceTime) ? sourceTime : undefined;
          const whenMs = typeof when === "number" ? when : (typeof when === "string" ? safeNumber(Date.parse(when)) : undefined);
          const traceId = typeof ids.traceId === "string" ? ids.traceId.toLowerCase() : "";
          const spanId = typeof ids.spanId === "string" ? ids.spanId.toLowerCase() : "";
          const item = { kind: "backend", caseId, source: src.source, sourceIndex:index, ids, sourceTime: when,
            event: safeName(row.event ?? row.name) ??
              (src.source === "model-trace-registry.ndjson" ? "model.trace" :
               src.source === "engine-trace-registry.ndjson" ? "engine.trace" : undefined),
            stage: safeName(row.stage), phase: safeName(row.phase), model: safeId(row.model), provider: safeId(row.providerId),
            component: safeName(row.component ?? row.module), tool: safeName(row.tool ?? row.toolName),
            status: safeName(row.status), httpStatus: safeNumber(row.httpStatus ?? row.status_code),
            durationMs: safeNumber(row.durationMs ?? row.duration_ms), tokens: safeNumber(row.tokens),
            codes: diagnostics([row.error?.code, row.causeCode, row.code]).codes };
          const seq = write("backend.ndjson", item);
          if (seq && productRegistries.has(path.resolve(file)) &&
            (src.source === "engine-trace-registry.ndjson" || src.source === "model-trace-registry.ndjson") &&
            ids.sessionId && ids.messageId && /^[0-9a-f]{32}$/.test(traceId) &&
            traceId !== "0".repeat(32) && /^[0-9a-f]{16}$/.test(spanId) &&
            spanId !== "0".repeat(16) && Number.isFinite(whenMs)) {
            const key = caseId + "/" + ids.sessionId + "/" + ids.messageId;
            if (!turnTraceRecords.has(key)) turnTraceRecords.set(key, []);
            turnTraceRecords.get(key).push({ seq, source: src.source, ids: { ...ids, traceId, spanId }, sourceTime: whenMs });
          }
        });
        Object.assign(src, truncated);
      } catch (e) { src.problem = e.code ?? "read-error"; }
      finally { if (fd !== undefined) closeSync(fd); }
    }
    stats.ended = iso();
    stats.networkHealth = buildNetworkHealth();
    for (const fd of fds.values()) closeSync(fd);
    stats.traceIndexes = traceIndex.finish(stats);
    writeFileSync(path.join(runDir, "capture-stats.json"), JSON.stringify(stats, null, 2), { mode: 0o600 });
    pending = []; requests.clear(); bgRequests.clear(); countedRequests.clear(); owners.clear(); known.clear(); openWorkspaceSse.clear(); routeLatencies.clear();
    return stats;
  }

  function reconcileDesktopTraces(job, row) {
    if (!closed || (job.special_driver && job.case_id!=="FLOW-SESSION-E2E") ||
        job.case_id !== row.case_id || !job.run_id || job.run_id !== row.run_id ||
        !Array.isArray(row.turns) || !row.turns.length) return 0;
    let matched = 0;
    for (const turn of row.turns) {
      const diagnostic = ["failed", "blocked", "timeout", "cancelled"].includes(turn.status);
      if ((!diagnostic && turn.status !== "completed") || turn.trace_evidence || turn.diagnostic_trace ||
          turn.submission_correlation==="ambiguous-http" ||
          (!turn.engine_user_message_observed_at && !turn.assistant_message_id)) continue;
      const receipt=findAcceptedPromptRequest(row.workspace_network ?? turn.network ?? [],row.workspaceId,turn);
      if (!receipt) continue;
      const operationId=receipt.operation_id_source==="response_header" && validOperationId(receipt.operationId)
        ? receipt.operationId : null;
      if (diagnostic && (!operationId || (turn.operationId && turn.operationId !== operationId) ||
          (turn.submit_request_id && turn.submit_request_id !== receipt.request_id) ||
          !Number.isFinite(receipt.response_at) || receipt.response_at < receipt.started_at ||
          receipt.response_at > turn.ended_at)) continue;
      if (!Number.isFinite(row.started_at) || !Number.isFinite(turn.ended_at) ||
          (Number.isFinite(row.ended_at) && turn.ended_at > row.ended_at) ||
          receipt.started_at < row.started_at || receipt.started_at >= turn.ended_at) continue;
      const key = row.case_id + "/" + turn.sessionId + "/" + turn.messageID;
      const records = (turnTraceRecords.get(key) ?? []).filter(({ids, sourceTime}) =>
        sourceTime >= receipt.started_at && sourceTime <= turn.ended_at &&
        (!ids.caseExecutionId || ids.caseExecutionId === row.run_id) &&
        (!ids.workspaceId || ids.workspaceId === row.workspaceId) &&
        (!operationId || !ids.operationId || ids.operationId === operationId));
      const engine = records.filter(record => record.source === "engine-trace-registry.ndjson");
      const model = records.filter(record => record.source === "model-trace-registry.ndjson" && record.ids.modelCallId);
      const engineTraceIds = new Set(engine.map(record => record.ids.traceId));
      // A failed prompt may never reach the model. Only diagnostics may use a unique engine trace alone.
      const candidates = diagnostic && !model.length ? engineTraceIds :
        new Set(model.map(record => record.ids.traceId).filter(traceId => engineTraceIds.has(traceId)));
      if (candidates.size !== 1) continue;
      const [traceId] = candidates;
      const transportTrace=/^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(receipt.traceparent??"")?.[1];
      if (transportTrace && transportTrace.toLowerCase()!==traceId) continue;
      const matchingEngine = engine.filter(record => record.ids.traceId === traceId);
      const matchingModel = model.filter(record => record.ids.traceId === traceId);
      const exactModelSpans = matchingModel.flatMap(record => {
        const engineSeq = matchingEngine.filter(item => item.ids.spanId === record.ids.spanId).map(item => item.seq);
        return engineSeq.length ? [{spanId:record.ids.spanId, modelCallId:record.ids.modelCallId, modelSeq:record.seq, engineSeq}] : [];
      });
      const evidence = {
        source: "backend-registries",
        traceId, requestId:receipt.request_id,
        journal: "../../backend.ndjson",
        traceModelCalls: matchingModel.length,
        exactModelSpans,
        records: [...matchingEngine, ...matchingModel]
          .map(({seq, source, sourceTime, ids}) => ({seq, source, sourceTime, spanId: ids.spanId,
            ...(ids.modelCallId ? {modelCallId: ids.modelCallId} : {})})),
      };
      if (diagnostic) {
        turn.diagnostic_trace = { ...evidence, scope: matchingModel.length ? "engine-and-model" : "engine-only" };
      } else {
        turn.traceId ??= traceId;
        turn.trace_evidence = evidence;
      }
      matched++;
    }
    return matched;
  }

  write("events.ndjson", { kind: "capture-start" });
  return { onEvent, noteRow, setCase, close, reconcileDesktopTraces, snapshotHealth, noteExistingWorkspaces };
}
