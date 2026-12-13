// Cross-window Chromium NetLog socket lifecycle & SSE release tracker.
// Tracks every (source, socket, boundAt) binding independently so:
// - rebinding never pairs an old socket's release with a new socket's cancel (no negative delays)
// - late cancel on an old owner never contaminates the new owner of a reused socket
// - REQUEST_ALIVE:e, SOCKET_IN_USE:e, and SOCKET_ALIVE:e remain strictly separated.

const SSE_ROUTES = new Set([
  '/activity/stream',
  '/workspace/:id/mobilecoder/event',
  '/venusguard/api/v1/host/stream',
]);

export function isSseRoute(route, contentType = '') {
  if (typeof contentType === 'string' && /^\s*text\/event-stream\s*(?:;|$)/i.test(contentType)) return true;
  return typeof route === 'string' && SSE_ROUTES.has(route);
}

// Chromium usually emits an array of header lines. Never persist header data.
function responseContentType(headers) {
  if (typeof headers === 'string') return headers.match(/^[ \t]*content-type[ \t]*:[ \t]*([^\r\n]+)/im)?.[1];
  if (Array.isArray(headers)) {
    for (const line of headers) {
      if (typeof line !== 'string') continue;
      const type = responseContentType(line);
      if (type) return type;
    }
  } else if (headers && typeof headers === 'object') {
    return Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  }
}

function lastBound(request) {
  return request.segments.findLast(s => s.socket != null && s.bound != null);
}

export function createSocketLifecycleTracker({ origin, routeMeta, maxCarryOver = 512 } = {}) {
  const entries = new Map();       // sourceId -> request record
  const controllers = new Map();   // controllerId -> request record
  const jobs = new Map();          // jobId -> segment record
  const jobToEntry = new Map();    // jobId -> request record
  const activeSockets = new Map(); // socketId -> active socket state
  const completedSockets = [];     // sockets closed during current window

  function ensureSocket(socketId, tick, k) {
    let sock = activeSockets.get(socketId);
    if (!sock) {
      sock = {
        socket: socketId,
        openedAt: tick,
        firstWindow: k,
        lastWindow: k,
        ownerSource: null,
        method: null,
        route: null,
        workspaceId: null,
        isSse: false,
        boundAt: null,
        cancelAt: null,
        requestEndAt: null,
        inUseEndAt: null,
        closedAt: null,
        reuses: 0,
        bindings: [],
      };
      activeSockets.set(socketId, sock);
    }
    sock.lastWindow = k;
    return sock;
  }

  function bindingCancelDelay(binding) {
    if (!binding || binding.cancelAt == null || binding.inUseEndAt == null) return null;
    if (binding.inUseEndAt < binding.cancelAt) return null;
    return Number(((binding.inUseEndAt - binding.cancelAt) * 1000).toFixed(3));
  }

  function closeSocket(socketId, tick) {
    const sock = activeSockets.get(socketId);
    if (!sock) return;
    sock.closedAt = tick;
    const lastBinding = sock.bindings.at(-1) ?? null;
    const cancelToReleaseMs = bindingCancelDelay(lastBinding);
    const heldMs = lastBinding?.boundAt != null && lastBinding?.inUseEndAt != null
      ? Number(((lastBinding.inUseEndAt - lastBinding.boundAt) * 1000).toFixed(3))
      : null;
    completedSockets.push({
      kind: 'socket-lifecycle',
      ...sock,
      releaseStatus: lastBinding?.inUseEndAt != null ? 'confirmed' : 'unknown',
      heldMs,
      cancelToReleaseMs,
    });
    activeSockets.delete(socketId);
  }

  function observeEvent(e, k = 1) {
    if (!e || e.cat !== 'netlog' || !Number.isFinite(e.ts) || !Number.isSafeInteger(Number(e.id))) return;
    const id = Number(e.id);
    const tick = e.ts / 1e6;
    const p = e.args?.params;
    const dep = p?.source_dependency?.id;

    if (e.name === 'SOCKET_ALIVE') {
      if (e.ph === 'b') ensureSocket(id, tick, k);
      else if (e.ph === 'e') closeSocket(id, tick);
      return;
    }

    // SOCKET_IN_USE:e is the authoritative occupancy release for the socket's current binding.
    if (e.name === 'SOCKET_IN_USE' && e.ph === 'e') {
      const sock = activeSockets.get(id);
      const lastBinding = sock?.bindings.at(-1);
      if (lastBinding && lastBinding.inUseEndAt == null && tick >= lastBinding.boundAt) {
        sock.inUseEndAt = tick;
        lastBinding.inUseEndAt = tick;
        lastBinding.releaseWindow = k;
        lastBinding.cancelToReleaseMs = bindingCancelDelay(lastBinding);
        const owner = sock.ownerSource != null ? entries.get(sock.ownerSource) : null;
        if (owner) {
          const seg = owner.segments.findLast(item => item.socket === id && item.bound === lastBinding.boundAt);
          if (seg) seg.inUseEndAt = tick;
        }
      }
      return;
    }

    if (e.name === 'URL_REQUEST_START_JOB' && e.ph === 'b' &&
        (!origin || p?.url?.startsWith(origin + '/')) &&
        /^(GET|OPTIONS|POST|PUT|HEAD|DELETE|PATCH)$/.test(p?.method ?? '')) {
      const meta = routeMeta ? routeMeta(p.url, p.method) : { route: p.url, ids: {} };
      if (!meta) return;
      if (!entries.has(id)) {
        entries.set(id, {
          kind: 'request',
          source: id,
          method: p.method,
          route: meta.route,
          workspaceId: meta.ids?.workspaceId ?? null,
          permissionId: meta.ids?.permissionId ?? null,
          isSse: p.method === 'GET' && isSseRoute(meta.route),
          firstWindow: k,
          lastWindow: k,
          start: tick,
          segments: [],
        });
      }
    }

    const r = entries.get(id);
    if (r) r.lastWindow = k;
    if (e.name === 'HTTP_STREAM_JOB_CONTROLLER_BOUND' && r && Number.isSafeInteger(dep)) {
      controllers.set(dep, r);
    }
    if (e.name === 'HTTP_STREAM_REQUEST_STARTED_JOB' && controllers.has(id) && Number.isSafeInteger(dep)) {
      const owner = controllers.get(id);
      const seg = { id: dep };
      owner.segments.push(seg);
      jobs.set(dep, seg);
      jobToEntry.set(dep, owner);
    }
    if (r && e.name === 'HTTP_TRANSACTION_SEND_REQUEST' && e.ph === 'b') r.sent = tick;
    if (r?.method === 'GET' && (e.name === 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS' ||
        e.name === 'URL_REQUEST_RESPONSE_HEADERS_RECEIVED')) {
      const type = responseContentType(p?.headers ?? p?.response_headers);
      if (typeof type === 'string' && type.trim()) {
        // A known SSE endpoint may also return a JSON error. Prefer an observed MIME type.
        r.isSse = isSseRoute(null, type);
        const seg = lastBound(r);
        const sock = seg && activeSockets.get(seg.socket);
        if (sock?.ownerSource === r.source && sock.boundAt === seg.bound) {
          sock.isSse = r.isSse;
          sock.bindings.at(-1).isSse = r.isSse;
        }
      }
    }
    if (r && r.canceledAt == null && (e.name === 'CANCELLED' || e.name === 'URL_REQUEST_DELEGATE_CANCELLED' ||
        (e.name === 'URL_REQUEST_START_JOB' && p?.net_error === -3))) {
      r.canceledAt = tick;
      // A missing release on an earlier segment does not make it the active binding.
      const seg = lastBound(r);
      const sock = seg && activeSockets.get(seg.socket);
      if (sock?.ownerSource === r.source && sock.boundAt === seg.bound &&
          seg.bound <= tick && (seg.inUseEndAt == null || seg.inUseEndAt >= tick)) {
        seg.cancelAt = sock.cancelAt = tick;
        const binding = sock.bindings.at(-1);
        binding.cancelAt = tick;
        binding.cancelToReleaseMs = bindingCancelDelay(binding);
      }
    }
    if (r && e.name === 'REQUEST_ALIVE' && e.ph === 'e') {
      r.end = tick;
      const lastSeg = lastBound(r);
      if (lastSeg?.socket != null) {
        const sock = activeSockets.get(lastSeg.socket);
        if (sock && sock.ownerSource === r.source) sock.requestEndAt ??= tick;
      }
    }

    let s = jobs.get(id);
    if (!s) return;
    if (e.name === 'SOCKET_POOL' && e.ph === 'b') s.poolStart = tick;
    if (e.name === 'SOCKET_POOL' && e.ph === 'e') s.poolEnd = tick;
    if (e.name === 'SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP') s.stalledGroup = tick;
    if (e.name === 'SOCKET_POOL_STALLED_MAX_SOCKETS') s.stalledGlobal = tick;
    if (e.name === 'SOCKET_POOL_REUSED_AN_EXISTING_SOCKET') s.reused = true;
    if (e.name === 'SOCKET_POOL_BOUND_TO_SOCKET' && Number.isSafeInteger(dep)) {
      const owner = jobToEntry.get(id);
      if (s.bound != null) {
        // A retry can bind twice under a single stream job. Do not copy the previous release.
        if (s.bound === tick && s.socket === dep) return;
        s = { id };
        owner.segments.push(s);
        jobs.set(id, s);
      }
      s.bound = tick;
      s.socket = dep;
      const sock = ensureSocket(dep, tick, k);
      if (sock.ownerSource != null && sock.ownerSource !== owner?.source) sock.reuses += 1;
      sock.ownerSource = owner?.source ?? null;
      sock.method = owner?.method ?? null;
      sock.route = owner?.route ?? null;
      sock.workspaceId = owner?.workspaceId ?? null;
      sock.isSse = Boolean(owner?.isSse);
      sock.boundAt = tick;
      sock.inUseEndAt = null;
      sock.requestEndAt = null;
      sock.cancelAt = null; // Fresh binding has no cancel until cancelled while active
      sock.bindings.push({
        source: owner?.source ?? null,
        method: owner?.method ?? null,
        route: owner?.route ?? null,
        workspaceId: owner?.workspaceId ?? null,
        isSse: Boolean(owner?.isSse),
        boundAt: tick,
        boundWindow: k,
        cancelAt: null,
        inUseEndAt: null,
      });
    }
  }

  function flushWindow(k, { start, end, loss = false } = {}) {
    const emitted = [];
    const finishedCount = { requests: 0, carriedRequests: 0 };

    for (const [sourceId, r] of entries) {
      if (loss) r.loss = true;
      if (r.end != null) {
        finishedCount.requests += 1;
        // Pick the segment that actually received cancelAt (never an earlier already-released segment!).
        const canceledSeg = [...r.segments].reverse().find(seg => seg.cancelAt != null);
        const cancelToReleaseMs = bindingCancelDelay(canceledSeg);
        const releaseStatus = (canceledSeg ?? lastBound(r))?.inUseEndAt != null
          ? 'confirmed' : 'pending-socket-release';
        emitted.push({
          ...r,
          ...(r.isSse ? { releaseStatus, cancelToReleaseMs } : {}),
          k,
          loss: Boolean(r.loss || loss),
        });
        entries.delete(sourceId);
        for (const seg of r.segments) {
          jobs.delete(seg.id);
          jobToEntry.delete(seg.id);
        }
      } else {
        finishedCount.carriedRequests += 1;
      }
    }

    for (const [ctrlId, owner] of controllers) {
      if (!entries.has(owner.source)) controllers.delete(ctrlId);
    }

    if (entries.size > maxCarryOver) {
      const oldest = [...entries.values()].sort((a, b) => a.start - b.start).slice(0, entries.size - maxCarryOver);
      for (const r of oldest) {
        emitted.push({ ...r, k, loss: true, evicted: true });
        entries.delete(r.source);
        for (const seg of r.segments) {
          jobs.delete(seg.id);
          jobToEntry.delete(seg.id);
        }
      }
    }

    const socketEvents = completedSockets.splice(0, completedSockets.length);
    const activeSnapshot = [...activeSockets.values()]
      .filter(sock => sock.ownerSource != null && sock.inUseEndAt == null && sock.closedAt == null)
      .map(sock => ({ ...sock, bindings: sock.bindings.map(b => ({ ...b })) }));

    const header = {
      kind: 'window',
      k,
      start,
      end,
      loss,
      requests: finishedCount.requests,
      carriedRequests: finishedCount.carriedRequests,
      activeSockets: activeSnapshot.length,
    };
    return [
      header,
      ...emitted,
      ...socketEvents.map(s => ({ ...s, k, loss })),
      ...(activeSnapshot.length ? [{ kind: 'active-sockets', k, sockets: activeSnapshot }] : []),
    ];
  }

  function flushAllRemaining(k, { loss = false } = {}) {
    const records = [];
    for (const r of entries.values()) {
      // A rotation may have hidden REQUEST_ALIVE:e. Absence of that event
      // does not prove the request is still open at the end of this run.
      records.push({ ...r, k, loss: Boolean(r.loss || loss), openAtStop: null,
        endStatus: r.lastWindow < k ? 'unobserved-after-rotation' : 'unobserved-at-stop',
        releaseStatus: 'unknown', cancelToReleaseMs: null });
    }
    for (const sock of activeSockets.values()) {
      if (sock.ownerSource != null) {
        const lastBinding = sock.bindings.at(-1) ?? null;
        records.push({
          kind: 'socket-lifecycle',
          ...sock,
          k,
          loss,
          openAtStop: true,
          releaseStatus: lastBinding?.inUseEndAt != null ? 'confirmed' : 'unknown',
          cancelToReleaseMs: bindingCancelDelay(lastBinding),
        });
      }
    }
    entries.clear();
    controllers.clear();
    jobs.clear();
    jobToEntry.clear();
    activeSockets.clear();
    return records;
  }

  return {
    observeEvent,
    flushWindow,
    flushAllRemaining,
    getActiveSockets: () => [...activeSockets.values()],
    getCarriedRequestCount: () => entries.size,
  };
}

// Merge evidence before counting. A request may have been flushed before its socket released,
// and the same binding may also occur in several active-sockets snapshots.
export function summarizeSocketOccupancy(records, targetTick) {
  const holders = [], ambiguous = [], unknownRelease = [];
  const bindings = new Map();
  const latest = new Map();
  const closed = new Map();
  const lossWindows = new Set();
  let dataLoss = false;

  function add(socket, b, r) {
    if (socket == null || b.boundAt == null || b.boundAt > targetTick) return;
    const key = [socket, b.source, b.boundAt].join(':');
    const entry = bindings.get(key) ?? {
      socket, source: b.source, method: b.method, route: b.route,
      workspaceId: b.workspaceId ?? null, isSse: Boolean(b.isSse), boundAt: b.boundAt,
    };
    // A boundary snapshot can predate the response headers. Prefer final per-binding evidence.
    const priority = r.kind === 'socket-lifecycle' ? 3 : r.kind === 'request' ? 2 : 1;
    if (typeof b.isSse === 'boolean' && priority >= (entry.mimePriority ?? 0)) {
      entry.isSse = b.isSse;
      entry.mimePriority = priority;
    }
    entry.inUseEndAt ??= b.inUseEndAt;
    entry.firstWindow ??= b.boundWindow ?? r.firstWindow ?? r.k;
    entry.lastWindow = Math.max(entry.lastWindow ?? 0, b.releaseWindow ?? r.k ?? 0);
    if (r.loss || r.evicted) entry.loss = true;
    if (r.kind === 'request') {
      entry.requestEndAt = r.end;
      entry.superseded = b.superseded;
    }
    bindings.set(key, entry);
    latest.set(socket, Math.max(latest.get(socket) ?? -Infinity, b.boundAt));
  }

  for (const r of records ?? []) {
    if (!r) continue;
    if (r.loss || r.evicted) {
      dataLoss = true;
      if (r.kind === 'window') lossWindows.add(r.k);
    }
    if (r.kind === 'request' && Array.isArray(r.segments)) {
      const last = lastBound(r);
      for (const seg of r.segments) {
        add(seg.socket, {
          source: r.source, method: r.method, route: r.route, workspaceId: r.workspaceId,
          isSse: r.isSse, boundAt: seg.bound, inUseEndAt: seg.inUseEndAt, superseded: seg !== last,
        }, r);
      }
    } else if (r.kind === 'socket-lifecycle' || r.kind === 'active-sockets') {
      for (const s of r.kind === 'active-sockets' ? r.sockets ?? [] : [r]) {
        if (s.closedAt != null) closed.set(s.socket, s.closedAt);
        const list = s.bindings?.length ? s.bindings : [{ ...s, source: s.ownerSource }];
        for (const b of list) add(s.socket, b, r);
      }
    }
  }

  for (const b of bindings.values()) {
    // A close or reuse rules out a holder at this tick but is not a measured release time.
    if (closed.get(b.socket) <= targetTick || latest.get(b.socket) > b.boundAt) continue;
    const { socket, source, method, route, workspaceId, isSse, boundAt, inUseEndAt } = b;
    const identity = { socket, source, method, route, workspaceId, isSse, boundAt };
    if (inUseEndAt != null) {
      if (inUseEndAt <= targetTick) continue;
      const degraded = b.loss || [...lossWindows].some(k => k >= b.firstWindow && k <= b.lastWindow);
      holders.push({ ...identity, inUseEndAt, status: degraded ? 'degraded-by-loss' : 'confirmed' });
    } else if (b.superseded || b.requestEndAt != null) {
      ambiguous.push({ ...identity, requestEndAt: b.requestEndAt, reason: b.superseded
        ? 'superseded-binding-without-in-use-end' : 'request-end-only-no-socket-in-use-end' });
    } else {
      unknownRelease.push({ ...identity, status: 'unknown-release' });
    }
  }
  const sseCount = holders.filter(h => h.isSse).length;
  return {
    targetTick,
    dataLoss,
    confidence: dataLoss || unknownRelease.length || ambiguous.length ? 'degraded' : 'complete',
    occupiedCount: holders.length,
    sseCount,
    nonSseCount: holders.length - sseCount,
    ambiguousCount: ambiguous.length,
    unknownReleaseCount: unknownRelease.length,
    holders: holders.sort((a, b) => a.boundAt - b.boundAt),
    ambiguous,
    unknownRelease,
  };
}
