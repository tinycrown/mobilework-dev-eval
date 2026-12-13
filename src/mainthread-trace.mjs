import { monitorEventLoopDelay } from 'node:perf_hooks';

export function createEventLoopLagMonitor({ resolutionMs = 20 } = {}) {
  const h = monitorEventLoopDelay({ resolution: resolutionMs });
  let startedAt = null;
  let stoppedAt = null;
  let active = false;

  const nsToMs = ns => Number.isFinite(ns) && ns >= 0 ? Number((ns / 1e6).toFixed(3)) : null;

  return {
    start() {
      if (active) return;
      h.reset();
      h.enable();
      startedAt = Date.now();
      active = true;
    },
    stop() {
      if (!active) return this.snapshot();
      h.disable();
      stoppedAt = Date.now();
      active = false;
      return this.snapshot();
    },
    snapshot() {
      const count = h.count;
      if (!count) {
        return {
          samples: 0,
          durationMs: startedAt ? (stoppedAt ?? Date.now()) - startedAt : 0,
          minMs: null,
          p50Ms: null,
          p95Ms: null,
          p99Ms: null,
          maxMs: null,
          meanMs: null,
        };
      }
      return {
        samples: count,
        durationMs: startedAt ? (stoppedAt ?? Date.now()) - startedAt : 0,
        minMs: nsToMs(h.min),
        p50Ms: nsToMs(h.percentile(50)),
        p95Ms: nsToMs(h.percentile(95)),
        p99Ms: nsToMs(h.percentile(99)),
        maxMs: nsToMs(h.max),
        meanMs: nsToMs(h.mean),
      };
    },
  };
}

export function classifyTraceEvent(event) {
  const cat = String(event?.cat ?? '').toLowerCase();
  const name = String(event?.name ?? '');
  if (cat.includes('blink.user_timing')) return 'other';
  if (cat.includes('v8.gc') || /^(minor|major|blink)gc\b/i.test(name) || /(?:^|[._:])gc(?:$|[._:])/i.test(name)) {
    return 'gc';
  }
  if (/(?:^|[.,-])(?:ipc|mojo)(?:$|[.,_-])/.test(cat) || /mojo|ipc|MessagePipe|Connector::OnWatcherHandleReady/i.test(name)) {
    return 'ipc';
  }
  if (/layout|recalculatestyle|stylerecalc|updatestyle|styleengine|resolvestyle/i.test(name)) {
    return 'layout_style';
  }
  if (/paint|composit|^commit$|updatelayertree|layerize|rastertask/i.test(name)) {
    return 'paint_composite';
  }
  if (cat.includes('v8.execute') ||
      /^(?:FunctionCall|EvaluateScript|EvaluateModule|RunMicrotasks|BlinkScheduler_PerformMicrotaskCheckpoint|V8[.:]+(?:CallFunction|Run|Execute|RunMicrotasks|CompileScript))$/i.test(name)) {
    return 'v8_js';
  }
  if (cat.includes('toplevel') || isTopLevelTask(name)) {
    return 'toplevel';
  }
  return 'other';
}

function isTopLevelTask(name) {
  return /(?:^|::)(?:RunTask|ProcessTaskFromWorkQueue)$/.test(name);
}

// Do not write page-supplied mark names, source paths or URL arguments. Keep
// trace symbols such as ThreadControllerImpl::RunTask and V8.GC_SCAVENGER.
function traceName(name, cat) {
  if (typeof name !== 'string' || name.length > 120 || String(cat).includes('blink.user_timing')) return 'unknown';
  return /^(?:(?:[vV]8|BlinkGC)\.)?[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*)*$/.test(name) ? name : 'unknown';
}

function traceCategories(cat) {
  return typeof cat === 'string' && /^[\w.,-]{1,120}$/.test(cat) ? cat : '';
}

// Only emit approved fields, including when the caller passes pre-normalized spans.
function publicSpan(s) {
  const {pid, tid, threadKey, threadName, category, startSec, endSec, durMs} = s;
  return {pid, tid, threadKey, threadName, name: traceName(s.name, s.cat), cat: traceCategories(s.cat),
    category, startSec, endSec, durMs, functionName: null, script: null, line: null};
}

export function extractThreadNames(events, seedMap = new Map()) {
  const names = new Map(seedMap); // "pid:tid" -> threadName
  for (const e of events ?? []) {
    if (e?.ph === 'M' && e.name === 'thread_name' && typeof e.args?.name === 'string') {
      names.set(`${e.pid ?? 0}:${e.tid ?? 0}`, e.args.name);
    }
  }
  return names;
}

// Convert raw Chromium Trace events (X and thread-scoped B/E including unnamed E) into normalized spans.
export function normalizeTraceSpans(events, threadNames = new Map()) {
  const spans = [];
  const threadStacks = new Map(); // threadKey -> stack of open 'B' events
  for (const e of events ?? []) {
    if (!e || e.ph === 'M' || !Number.isFinite(e.ts)) continue;
    const threadKey = `${e.pid ?? 0}:${e.tid ?? 0}`;
    const threadName = threadNames.get(threadKey) ?? null;
    if (e.ph === 'X' && Number.isFinite(e.dur) && e.dur >= 0) {
      spans.push({
        pid: e.pid ?? null,
        tid: e.tid ?? null,
        threadKey,
        threadName,
        name: traceName(e.name, e.cat),
        cat: traceCategories(e.cat),
        category: classifyTraceEvent(e),
        startSec: e.ts / 1e6,
        endSec: (e.ts + e.dur) / 1e6,
        durMs: Number((e.dur / 1000).toFixed(3)),
      });
    } else if (e.ph === 'B') {
      if (!threadStacks.has(threadKey)) threadStacks.set(threadKey, []);
      threadStacks.get(threadKey).push(e);
    } else if (e.ph === 'E') {
      const stack = threadStacks.get(threadKey);
      if (!stack?.length) continue;
      let idx = stack.length - 1;
      // Support both unnamed E events (pop top of thread stack) and named E events.
      if (e.name) {
        idx = stack.findLastIndex(open => open.name === e.name);
        if (idx < 0) continue;
      }
      const [start] = stack.splice(idx, 1);
      if (start && e.ts >= start.ts) {
        const durUs = e.ts - start.ts;
        spans.push({
          pid: e.pid ?? start.pid ?? null,
          tid: e.tid ?? start.tid ?? null,
          threadKey,
          threadName,
          name: traceName(start.name, start.cat),
          cat: traceCategories(start.cat),
          category: classifyTraceEvent(start),
          startSec: start.ts / 1e6,
          endSec: e.ts / 1e6,
          durMs: Number((durUs / 1000).toFixed(3)),
        });
      }
    }
  }
  return spans;
}

// Integer microseconds keep thousands of short calls from rounding away. Assign
// each interval to the innermost original span, never the shortest clipped one.
// Sorting plus a path-compressed successor index avoids scanning all spans at
// every boundary. Each time slice is attributed once, in O(n log n) overall.
export function exclusiveWindowTime(spans, win, topN) {
  const windowUs = Math.round((win.endSec - win.startSec) * 1e6);
  const clipped = [];
  const boundaries = new Set();
  let longestOverlapUs = 0, longestTaskMs = null;
  for (const s of spans) {
    const start = Math.max(0, Math.round((s.startSec - win.startSec) * 1e6));
    const end = Math.min(windowUs, Math.round((s.endSec - win.startSec) * 1e6));
    if (end <= start) continue;
    clipped.push({ s, start, end });
    boundaries.add(start);
    boundaries.add(end);
    // A microtask checkpoint also carries the "toplevel" category, but is
    // not a scheduler task. Do not join two adjacent tasks into a single stall.
    if (isTopLevelTask(s.name) && (end - start > longestOverlapUs ||
        (end - start === longestOverlapUs && s.durMs > longestTaskMs))) {
      longestOverlapUs = end - start;
      longestTaskMs = s.durMs;
    }
  }
  clipped.sort(({s: a}, {s: b}) => a.durMs - b.durMs || b.startSec - a.startSec ||
    Number(isTopLevelTask(a.name)) - Number(isTopLevelTask(b.name)));
  const points = [...boundaries].sort((a, b) => a - b);
  const index = new Map(points.map((t, i) => [t, i]));
  const next = new Uint32Array(points.length);
  for (let i = 0; i < next.length; i++) next[i] = i;
  function available(i) {
    while (next[i] !== i) {
      next[i] = next[next[i]];
      i = next[i];
    }
    return i;
  }
  const events = new Map(), categories = new Map();
  let busyUs = 0, shortUs = 0, shortCount = 0;
  for (const {s, start, end} of clipped) {
    let us = 0;
    for (let i = available(index.get(start)); points[i] < end; i = next[i]) {
      us += points[i + 1] - points[i];
      next[i] = available(i + 1);
    }
    if (!us) continue;
    busyUs += us;
    if (s.durMs < 1) { shortUs += us; shortCount++; }
    const name = traceName(s.name, s.cat);
    const key = s.category + '/' + name;
    const event = events.get(key) ?? { name, category: s.category, exclusiveUs: 0, count: 0 };
    event.exclusiveUs += us;
    event.count++;
    events.set(key, event);
    categories.set(s.category, (categories.get(s.category) ?? 0) + us);
  }
  const ranked = [...events.values()].sort((a, b) => b.exclusiveUs - a.exclusiveUs);
  return {
    overlapByCategoryMs: Object.fromEntries([...categories].map(([category, us]) => [category, us / 1000])),
    topExclusiveEvents: ranked.slice(0, topN).map(({name, category, exclusiveUs, count}) =>
      ({name, category, exclusiveMs: exclusiveUs / 1000, count})),
    shortSpanCount: shortCount,
    shortSpanExclusiveMs: shortUs / 1000,
    longestTopLevelOverlapMs: longestTaskMs == null ? null : longestOverlapUs / 1000,
    longestTopLevelTaskMs: longestTaskMs,
    // This is observed wall time within traced operations, not CPU utilization.
    // Without an OS scheduler trace a gap cannot be called idle.
    observedBusyMs: busyUs / 1000,
    observedBusyPct: windowUs ? Number((100 * busyUs / windowUs).toFixed(3)) : null,
    idleMs: null,
    accountedTotalMs: busyUs / 1000,
    unaccountedMs: (windowUs - busyUs) / 1000,
  };
}

function outermostLongTasks(spans, thresholdMs) {
  const byThread = new Map();
  for (const s of spans) {
    if (s.durMs < thresholdMs) continue;
    if (!byThread.has(s.threadKey)) byThread.set(s.threadKey, []);
    byThread.get(s.threadKey).push(s);
  }
  const outer = [];
  for (const list of byThread.values()) {
    list.sort((a, b) => a.startSec - b.startSec || b.durMs - a.durMs);
    let currentEnd = -Infinity;
    for (const s of list) {
      if (s.endSec <= currentEnd + 1e-6) continue;
      outer.push(s);
      currentEnd = Math.max(currentEnd, s.endSec);
    }
  }
  return outer.sort((a, b) => b.durMs - a.durMs);
}

// Two-pass approval POST -> OPTIONS matching: handles reverse arrival order and rejects identity conflicts.
export function buildApprovalFocusWindows(timelineRows) {
  const posts = new Map();
  const preflightsByInit = new Map();
  const requestCounts = new Map();
  for (const row of timelineRows ?? []) {
    if (row?.kind !== 'request') continue;
    if (row.requestId) requestCounts.set(row.requestId, (requestCounts.get(row.requestId) ?? 0) + 1);
    if (row.method === 'POST' && typeof row.route === 'string' && /\/permission\/[^/]+\/reply$/.test(row.route)) {
      posts.set(row.requestId, row);
    } else if (row.method === 'OPTIONS' && row.initiatorRequestId) {
      if (!preflightsByInit.has(row.initiatorRequestId)) preflightsByInit.set(row.initiatorRequestId, []);
      preflightsByInit.get(row.initiatorRequestId).push(row);
    }
  }
  const windows = [];
  for (const [reqId, post] of posts) {
    const candidates = preflightsByInit.get(reqId) ?? [];
    if (candidates.length !== 1 || requestCounts.get(reqId) !== 1) continue;
    const pre = candidates[0];
    // A redirect can reuse a CDP id. Never attach its preflight to a different hop.
    if (requestCounts.get(pre.requestId) !== 1 || post.hop || pre.hop) continue;
    if (pre.route !== post.route || pre.originKey !== post.originKey ||
        pre.workspaceId !== post.workspaceId || pre.permissionId !== post.permissionId) continue;
    if (!Number.isFinite(pre.timestamp) || !Number.isFinite(post.timestamp) || pre.timestamp <= post.timestamp) continue;
    windows.push({
      id: post.requestId,
      permissionId: post.permissionId ?? null,
      workspaceId: post.workspaceId ?? null,
      startSec: post.timestamp,
      endSec: pre.timestamp,
    });
  }
  return windows;
}

function evaluateWindowCoverage(win, traceWindows, rendererPid, rendererTid) {
  // A raw offline trace may lack capture metadata. A collector that explicitly
  // supplied an empty set of windows has provided no coverage at all.
  if (traceWindows === undefined) return 'unknown';
  if (!Array.isArray(traceWindows) || !traceWindows.length) return 'missing';
  const valid = traceWindows
    .filter(w => Number.isFinite(w?.minTsSec) && Number.isFinite(w.maxTsSec) && w.maxTsSec > w.minTsSec &&
      !w.loss && !w.timedOut && !w.targetMissing && (w.targetPid == null || w.targetPid === rendererPid) &&
      (w.targetTid == null || w.targetTid === rendererTid))
    .map(w => ({ start: Math.max(w.minTsSec, win.startSec), end: Math.min(w.maxTsSec, win.endSec) }))
    .filter(w => w.end > w.start)
    .sort((a, b) => a.start - b.start);
  if (!valid.length) return 'missing';
  // Never round away a gap. A 1 ms gap can cover the entire preflight delay.
  let curEnd = win.startSec;
  for (const seg of valid) {
    if (seg.start > curEnd) return 'partial';
    curEnd = Math.max(curEnd, seg.end);
    if (curEnd >= win.endSec) return 'full';
  }
  return 'partial';
}

export function analyzeMainThreadTrace(eventsOrSpans, {
  longTaskThresholdMs = 50,
  focusWindows = [],
  topN = 20,
  targetPid = null,
  targetTid = null,
  traceWindows,
  preNormalized = false,
} = {}) {
  const threadNames = preNormalized ? new Map() : extractThreadNames(eventsOrSpans);
  const allSpans = preNormalized ? (eventsOrSpans ?? []) : normalizeTraceSpans(eventsOrSpans, threadNames);

  const mainThreadKeys = new Set();
  const matchesTarget = (pid, tid) => (targetPid == null || pid === targetPid) && (targetTid == null || tid === targetTid);
  for (const s of allSpans) {
    if (s.threadName === 'CrRendererMain' && matchesTarget(s.pid, s.tid)) {
      mainThreadKeys.add(s.threadKey);
    }
  }
  for (const [k, name] of threadNames) {
    if (name === 'CrRendererMain') {
      const [pid, tid] = k.split(':').map(Number);
      if (matchesTarget(pid, tid)) mainThreadKeys.add(k);
    }
  }
  // The browser trace may include multiple tabs and IO threads. Neither the
  // first renderer nor all threads in a PID are a safe replacement for the tab.
  const rendererStatus = mainThreadKeys.size === 1 ? 'bound' : mainThreadKeys.size ? 'ambiguous' : 'missing';
  const rendererThreadKey = rendererStatus === 'bound' ? [...mainThreadKeys][0] : null;
  const [rendererPid, rendererTid] = rendererThreadKey ? rendererThreadKey.split(':').map(Number) : [null, null];
  const mainSpans = rendererStatus === 'bound'
    ? allSpans.filter(s => s.threadKey === rendererThreadKey && s.pid === rendererPid)
    : [];
  const ipcSpans = mainSpans.filter(s => s.category === 'ipc');

  const byCategory = {};
  for (const s of mainSpans) {
    const b = (byCategory[s.category] ??= { count: 0, totalMs: 0, maxMs: 0 });
    b.count += 1;
    b.totalMs = Number((b.totalMs + s.durMs).toFixed(3));
    if (s.durMs > b.maxMs) b.maxMs = s.durMs;
  }

  const longTasks = outermostLongTasks(mainSpans, longTaskThresholdMs);
  const gcSpans = mainSpans.filter(s => s.category === 'gc');

  const windowCorrelations = [];
  for (const win of focusWindows ?? []) {
    if (!Number.isFinite(win?.startSec) || !Number.isFinite(win?.endSec) || win.endSec <= win.startSec) continue;
    const windowMs = Math.round((win.endSec - win.startSec) * 1e6) / 1000;
    const coverageStatus = rendererStatus === 'bound'
      ? evaluateWindowCoverage(win, traceWindows, rendererPid, rendererTid) : 'missing';
    if (coverageStatus === 'missing' || coverageStatus === 'partial') {
      windowCorrelations.push({
        id: win.id ?? null,
        windowMs,
        coverageStatus,
        rendererStatus,
        accountedTotalMs: null,
        unaccountedMs: null,
        observedBusyMs: null,
        observedBusyPct: null,
        idleMs: null,
        longestTopLevelOverlapMs: null,
        longestTopLevelTaskMs: null,
        shortSpanExclusiveMs: null,
        shortSpanCount: null,
        topExclusiveEvents: [],
        overlappingCount: null,
        dominantCategory: 'missing',
        overlapByCategoryMs: null,
        topSpans: [],
      });
      continue;
    }
    const overlapping = mainSpans
      .filter(s => s.startSec < win.endSec && s.endSec > win.startSec && s.durMs > 0)
      .sort((a, b) => b.durMs - a.durMs);
    const exclusive = exclusiveWindowTime(overlapping, win, topN);
    const dominant = Object.entries(exclusive.overlapByCategoryMs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'unattributed';
    windowCorrelations.push({
      id: win.id ?? null,
      windowMs,
      coverageStatus,
      rendererStatus,
      ...exclusive,
      overlappingCount: overlapping.length,
      dominantCategory: dominant,
      topSpans: overlapping.slice(0, 5).map(publicSpan),
    });
  }

  return {
    totalSpans: mainSpans.length,
    allThreadSpans: allSpans.length,
    filteredToCrRendererMain: rendererStatus === 'bound',
    rendererStatus,
    rendererThreadKey,
    rendererPid,
    rendererTid,
    targetPid,
    targetTid,
    longTaskThresholdMs,
    longTaskCount: rendererStatus === 'bound' ? longTasks.length : null,
    topLongTasks: longTasks.slice(0, topN).map(publicSpan),
    byCategory,
    gc: {
      count: gcSpans.length,
      totalMs: Number(gcSpans.reduce((acc, s) => acc + s.durMs, 0).toFixed(3)),
      maxMs: gcSpans.reduce((max, s) => Math.max(max, s.durMs), 0),
    },
    ipc: {
      count: ipcSpans.length,
      totalMs: Number(ipcSpans.reduce((acc, s) => acc + s.durMs, 0).toFixed(3)),
      maxMs: ipcSpans.reduce((max, s) => Math.max(max, s.durMs), 0),
    },
    windowCorrelations,
  };
}

function stats(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!valid.length) return { count: 0, p50: null, p95: null, max: null, avg: null };
  const p = q => valid[Math.min(valid.length - 1, Math.ceil(valid.length * q) - 1)];
  const avg = Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(3));
  return { count: valid.length, p50: p(0.5), p95: p(0.95), max: valid.at(-1), avg };
}

export function summarizeSidebarAB(samples) {
  const validSamples = (samples ?? []).filter(s => s.valid !== false && (s.httpStatus == null || s.httpStatus === 200));
  const expanded = validSamples.filter(s => s.sidebarState === 'expanded');
  const collapsed = validSamples.filter(s => s.sidebarState === 'collapsed');

  const pack = list => ({
    rounds: list.length,
    rendererFetchMs: stats(list.map(x => x.rendererFetchMs)),
    prePreflightMs: stats(list.map(x => x.prePreflightMs)),
    longTaskCount: stats(list.map(x => x.longTaskCount)),
    longTaskMaxMs: stats(list.map(x => x.longTaskMaxMs)),
    nodeEventLoopP95Ms: stats(list.map(x => x.nodeEventLoopLag?.p95Ms)),
  });

  const expSummary = pack(expanded);
  const colSummary = pack(collapsed);
  const delta = (a, b) => (a != null && b != null)
    ? { expanded: a, collapsed: b, deltaMs: Number((b - a).toFixed(3)), deltaPct: a !== 0 ? Number((((b - a) / Math.abs(a)) * 100).toFixed(2)) : null }
    : { expanded: a, collapsed: b, deltaMs: null, deltaPct: null };

  return {
    validRounds: validSamples.length,
    invalidRounds: (samples ?? []).length - validSamples.length,
    expanded: expSummary,
    collapsed: colSummary,
    comparison: {
      rendererFetchP50: delta(expSummary.rendererFetchMs.p50, colSummary.rendererFetchMs.p50),
      prePreflightP50: delta(expSummary.prePreflightMs.p50, colSummary.prePreflightMs.p50),
      longTaskMaxP50: delta(expSummary.longTaskMaxMs.p50, colSummary.longTaskMaxMs.p50),
    },
  };
}
