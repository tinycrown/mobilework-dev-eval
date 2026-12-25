import { createWriteStream, mkdirSync } from "node:fs";
import { finished } from "node:stream/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createEventLoopLagMonitor } from "./mainthread-trace.mjs";

const safeId = value => typeof value === "string" && /^[\w.:-]{1,160}$/.test(value) ? value : undefined;
const numeric = value => Number.isFinite(value) ? value : undefined;
const flag = value => typeof value === "boolean" ? value : undefined;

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
export function routeMeta(address, method) {
  let url;
  try { url = address instanceof URL ? address : new URL(address); } catch { return; }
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

const timerFields = ("requestTime proxyStart proxyEnd dnsStart dnsEnd connectStart connectEnd sslStart sslEnd " +
  "workerStart workerReady workerFetchStart workerRespondWithSettled workerRouterEvaluationStart " +
  "workerCacheLookupStart sendStart sendEnd pushStart pushEnd receiveHeadersStart receiveHeadersEnd").split(" ");

function responseFields(response, cached) {
  const timing = {};
  for (const field of timerFields) {
    if (Number.isFinite(response.timing?.[field])) timing[field] = response.timing[field];
  }
  const protocol = response.protocol;
  return {
    httpStatus: numeric(response.status),
    eventStream: response.mimeType ? response.mimeType==='text/event-stream' : undefined,
    protocol: /^(?:http\/[\d.]+|h[23](?:-[\d]+)?|quic|http\+quic|unknown)$/i.test(protocol) ? protocol : undefined,
    connectionId: numeric(response.connectionId),
    connectionReused: flag(response.connectionReused),
    fromCache: Boolean(cached || response.fromDiskCache || response.fromPrefetchCache),
    fromDiskCache: flag(response.fromDiskCache),
    fromServiceWorker: flag(response.fromServiceWorker),
    fromPrefetchCache: flag(response.fromPrefetchCache),
    timing: Object.keys(timing).length ? timing : undefined,
  };
}

// Network-wide observation is intentionally independent from case ownership,
// pending events and open-request health. Stream only allowlisted fields; never
// serialize a CDP envelope, URL, query, body, header or initiator stack.
export function createNetworkTimeline({ dir, readMessageConflict }) {
  const file = "network-timeline.ndjson";
  const stats = { file, rows: 0, requests: 0, options: 0, responses: 0, finished: 0, failed: 0,
    dropped: 0, evicted: 0, observerErrors: 0, writeErrors: 0, openAtClose: 0 };
  const active = new Map(), origins = new Map(), extra = new Map();
  const elLag = createEventLoopLagMonitor({ resolutionMs: 20 });
  elLag.start();
  let conflictBudget = 3, readingConflict = false;
  async function sampleConflict(entry) {
    if (!entry.conflict || closed || readingConflict || !conflictBudget || !readMessageConflict) return;
    readingConflict = true;
    conflictBudget--;
    try {
      const value = await readMessageConflict(entry.base.requestId, entry.origin);
      if (closed || !value) return;
      const code = typeof value.code === 'string' && /^MW\d{9}$/.test(value.code) ? value.code : undefined;
      const causeCode = ['registry_stale','execution_identity_stale'].includes(value.causeCode) ? value.causeCode : undefined;
      if (code || causeCode) write('conflict', { ...entry.base, code, causeCode });
    } catch { /* A diagnostic read must never affect settlement. */ }
    finally { readingConflict = false; }
  }
  let output, closed = false, closing;
  try {
    mkdirSync(dir, { recursive: true });
    output = createWriteStream(path.join(dir, file), { flags: "wx", mode: 0o600 });
    output.on("error", () => { stats.writeErrors++; });
  } catch { stats.writeErrors++; }

  function write(kind, fields = {}, counters = stats) {
    if (!output || output.destroyed || output.writableLength > 4 * 1024 * 1024) {
      counters.dropped++;
      return;
    }
    output.write(JSON.stringify({ seq: ++stats.rows, observedAt: new Date().toISOString(), kind, ...fields }) + "\n");
  }
  write("start", { version: 1, wallTime: Date.now() / 1000 });

  // Record only the overdue portion of a collector heartbeat. It bounds timer lateness,
  // not a renderer task or proof that Node was blocked for the entire interval.
  const observerDelay = stats.observerDelay = {
    intervalMs: 20, thresholdMs: 15, samples: 0, count: 0, maxDelayMs: null, dropped: 0,
  };
  let previousTick = performance.now();
  const heartbeat = setInterval(() => {
    if (closed) return;
    const now = performance.now();
    const late = Math.max(0, now - previousTick - observerDelay.intervalMs);
    previousTick = now; // Reset on actual delivery so one stall produces one interval.
    observerDelay.samples++;
    const delayMs = Math.round(late * 1000) / 1000;
    observerDelay.maxDelayMs = Math.max(observerDelay.maxDelayMs ?? 0, delayMs);
    if (late < observerDelay.thresholdMs) return;
    observerDelay.count++;
    // Anchor at delivery, not at a fixed process epoch. Only the elapsed duration
    // uses the monotonic clock. No request ID, network timestamp or role is inferred.
    const endWallMs = Date.now();
    try {
      write("observer-delay", { startWallMs: endWallMs - delayMs, endWallMs, delayMs }, observerDelay);
    } catch { observerDelay.dropped++; }
  }, observerDelay.intervalMs);
  heartbeat.unref();

  function emit(entry, kind, timestamp, fields) {
    const time = numeric(timestamp);
    // ExtraInfo and cache notifications have no monotonic time. Do not use
    // their delivery time as a substitute for the start of network I/O.
    const wallTime = kind === "request" ? entry.wallTime :
      time !== undefined && entry.offset !== undefined ? time + entry.offset : undefined;
    write(kind, { ...entry.base, timestamp: time, wallTime, ...fields });
  }
  function requestExtra(entry, requestTime) {
    emit(entry, "extra", undefined, { connectTiming: { requestTime } });
  }
  function observe(method, p = {}) {
    if (closed || typeof method !== "string" || !method.startsWith("Network.")) return;
    try {
      const requestId = safeId(p.requestId);
      if (!requestId) return;
      const prior = active.get(requestId);
      if (method === "Network.requestWillBeSentExtraInfo") {
        const requestTime = numeric(p.connectTiming?.requestTime);
        if (requestTime === undefined) return;
        if (prior) requestExtra(prior, requestTime);
        else {
          // ExtraInfo can precede the URL. Preserve a bounded number of scalar
          // timestamps only, and emit nothing until a local URL is verified.
          if (extra.size >= 1024) extra.delete(extra.keys().next().value);
          extra.set(requestId, requestTime);
        }
        return;
      }
      if (method === "Network.requestWillBeSent") {
        if (prior) {
          if (p.redirectResponse) {
            emit(prior, "response", p.timestamp, { ...responseFields(p.redirectResponse, prior.cached), redirect: true });
            emit(prior, "finished", p.timestamp, { redirect: true });
            stats.responses++; stats.finished++;
          } else stats.evicted++;
          active.delete(requestId);
        }
        const requestTime = extra.get(requestId);
        extra.delete(requestId);
        const r = p.request;
        if (!r || !/^(GET|POST|OPTIONS|PUT|PATCH|DELETE|HEAD)$/u.test(r.method)) return;
        let url;
        try { url = new URL(r.url); } catch { return; }
        const rm = routeMeta(url, r.method);
        if (!rm || !["http:", "https:"].includes(url.protocol)) return;
        if (!origins.has(url.origin)) origins.set(url.origin, "origin-" + (origins.size + 1));
        const base = {
          requestId, hop: prior ? prior.base.hop + 1 : 0, method: r.method,
          route: rm.route, originKey: origins.get(url.origin),
          workspaceId: rm.ids.workspaceId, permissionId: rm.ids.permissionId,
          initiatorRequestId: safeId(p.initiator?.requestId),
          resourceType: safeId(p.type), priority: safeId(r.initialPriority),
        };
        if (r.method==='GET' && rm.route==='/workspace/:id/mobilecoder/provider' && r.headers) {
          const slice=Object.entries(r.headers).find(([k])=>k.toLowerCase()==='x-mw-provider-slice');
          base.providerView=!slice?'full':slice[1]==='connected'?'connected':'unknown';
        }
        const wallTime = numeric(p.wallTime);
        const offset = wallTime !== undefined && Number.isFinite(p.timestamp) ? wallTime - p.timestamp : undefined;
        const entry = { base, wallTime, offset, origin:url.origin };
        if (active.size >= 8192) { active.delete(active.keys().next().value); stats.evicted++; }
        active.set(requestId, entry);
        stats.requests++;
        if (r.method === "OPTIONS") stats.options++;
        emit(entry, "request", p.timestamp);
        if (requestTime !== undefined) requestExtra(entry, requestTime);
        return;
      }
      if (!prior) return;
      switch (method) {
        case "Network.responseReceived":
          prior.conflict = p.response?.status === 409 && prior.base.method === 'GET' &&
            prior.base.route === '/workspace/:id/sessions/:id/messages' && p.response.mimeType === 'application/json';
          emit(prior, "response", p.timestamp, responseFields(p.response ?? {}, prior.cached));
          stats.responses++;
          break;
        case "Network.requestServedFromCache":
          prior.cached = true;
          emit(prior, "cache", p.timestamp, { fromCache: true });
          break;
        case "Network.resourceChangedPriority":
          prior.base.priority = safeId(p.newPriority);
          emit(prior, "priority", p.timestamp);
          break;
        case "Network.loadingFinished":
          emit(prior, "finished", p.timestamp, { encodedDataLength: numeric(p.encodedDataLength) });
          if (prior.conflict && p.encodedDataLength > 0 && p.encodedDataLength <= 16384) void sampleConflict(prior);
          stats.finished++;
          active.delete(requestId);
          break;
        case "Network.loadingFailed":
          emit(prior, "failed", p.timestamp, { canceled: flag(p.canceled),
            errorCode: /\bERR_[A-Z_0-9]{2,64}\b/u.exec(String(p.errorText ?? ""))?.[0],
            blockedReason: safeId(p.blockedReason), corsError: safeId(p.corsErrorStatus?.corsError) });
          stats.failed++;
          active.delete(requestId);
          break;
      }
    } catch { stats.observerErrors++; }
  }
  async function finish() {
    closed = true;
    clearInterval(heartbeat);
    stats.openAtClose = active.size;
    stats.nodeEventLoopLag = elLag.stop();
    try {
      if (output) {
        write("end", { wallTime: Date.now() / 1000, openAtClose: stats.openAtClose, dropped: stats.dropped,
          nodeEventLoopLag: stats.nodeEventLoopLag, observerDelay });
        output.end();
        await finished(output);
      }
    } catch { if (!stats.writeErrors) stats.writeErrors++; }
    active.clear(); extra.clear(); origins.clear();
    return stats;
  }
  return { observe, lagSnapshot: () => elLag.snapshot(), close: () => (closing ??= finish()) };
}
