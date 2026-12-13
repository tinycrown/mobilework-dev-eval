import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { evaluate } from './lib-cdp.mjs';
import { buildApprovalFocusWindows, exclusiveWindowTime, extractThreadNames, normalizeTraceSpans } from './mainthread-trace.mjs';

// The network collector can still be appending the last line when tracing ends.
// Preserve complete rows and distinguish absent input from zero approvals.
export async function readApprovalTimeline(file) {
  if (!file) return { timelineStatus: 'not-requested', focusWindows: [] };
  let text;
  try { text = await readFile(file, 'utf8'); }
  catch (err) {
    return { timelineStatus: err.code === 'ENOENT' ? 'missing' : 'unreadable', focusWindows: [] };
  }
  const rows = [];
  let timelineStatus = 'read';
  for (const line of text.replace(/^\uFEFF/, '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r?.kind === 'request') rows.push(r);
    } catch { timelineStatus = 'incomplete'; }
  }
  return { timelineStatus, focusWindows: buildApprovalFocusWindows(rows) };
}

// A trace can have no buffer loss and still miss approvals during rotation.
export function summarizeTraceCoverage(windows, correlations) {
  const counts = { full: 0, partial: 0, missing: 0, unknown: 0 };
  for (const w of correlations) counts[w.coverageStatus ?? 'unknown']++;
  const gaps = windows.map(w => w.gapFromPrevMs).filter(ms => ms > 0);
  return {
    approvals: counts,
    gapCount: gaps.length,
    totalGapMs: Number(gaps.reduce((sum, gap) => sum + gap, 0).toFixed(3)),
    unusableWindows: windows.filter(w => w.targetMissing || w.loss || w.timedOut ||
      !Number.isFinite(w.minTsSec) || !Number.isFinite(w.maxTsSec)).length,
  };
}

// Browser and IO activities are separate wall-clock observations. Never add
// their durations to the renderer's or infer idleness from a trace gap.
function browserWindowSummaries(raw, names, focus, meta) {
  if (!focus.length) return [];
  const threads = new Map();
  for (const [key, threadName] of names) {
    if (threadName !== 'CrBrowserMain' && threadName !== 'Chrome_IOThread') continue;
    const [pid, tid] = key.split(':').map(Number);
    if (pid > 0 && tid > 0) threads.set(key, { pid, tid, threadName, events: [] });
  }
  if (!threads.size) return [];
  if (!meta.loss) for (const e of raw) {
    if (e.ph !== 'X' && e.ph !== 'B' && e.ph !== 'E') continue;
    const thread = threads.get(e.pid + ':' + e.tid);
    if (!thread) continue;
    // Preserve both edges of a B/E pair spanning a focus window, even if
    // neither edge falls inside it. The X records can be filtered immediately.
    if (e.ph === 'X' && !focus.some(([a,b]) => e.ts < b && e.ts + e.dur > a)) continue;
    thread.events.push(e);
  }
  return [...threads.values()].map(({pid, tid, threadName, events}) => {
    const spans = normalizeTraceSpans(events, names);
    const windowCorrelations = focus.map(([start, end, id]) => {
      const startSec = start / 1e6, endSec = end / 1e6;
      const info = { id, windowMs: Math.round(end - start) / 1000 };
      const active = spans.filter(s => s.durMs > 0 && s.startSec < endSec && s.endSec > startSec);
      const covered = !meta.loss && startSec >= meta.minTsSec && endSec <= meta.maxTsSec;
      if (!covered || !active.length) {
        return { ...info, coverageStatus: covered ? 'unknown' : 'missing', overlappingCount: null,
          observedBusyMs: null, observedBusyPct: null, idleMs: null, accountedTotalMs: null,
          unaccountedMs: null, longestTopLevelOverlapMs: null, longestTopLevelTaskMs: null,
          shortSpanCount: null, shortSpanExclusiveMs: null, overlapByCategoryMs: null, topExclusiveEvents: [] };
      }
      return { ...info, coverageStatus: 'full', overlappingCount: active.length,
        ...exclusiveWindowTime(active, { startSec, endSec }, 20) };
    });
    return { pid, tid, threadName, windowCorrelations };
  });
}

// Browser-wide tracing includes overlays and unrelated renderer processes. A
// short-lived user timing mark identifies the page that actually owns this run.
export function createTraceWindow({continuous = false} = {}) {
  const marker = 'mw-qa-' + randomUUID();
  const endMarker = marker + '-end';
  const stamps = new Map();
  let focus = [];
  const overlaps = (start, end) => focus.some(([a,b]) => start < b && end > a);
  const raw = [];
  const targets = new Set();
  let count = 0;
  return {
    marker, endMarker,
    setFocusWindows(windows) {
      focus = windows.map(w => [w.startSec * 1e6, w.endSec * 1e6, w.id ?? null]);
    },
    async identify(page, signal, ending = false) {
      const id = JSON.stringify(ending ? endMarker : marker);
      await evaluate(page, `performance.mark(${id}); performance.clearMarks(${id}); true`, { signal, timeoutMs: 3000 });
    },
    observe(e) {
      if (e.cat === 'netlog') return;
      count++;
      const {pid,tid,ts,dur,ph,name,cat} = e;
      const isMark = (name === marker || name === endMarker) && cat?.includes('blink.user_timing');
      if (isMark) {
        targets.add(pid + ':' + tid);
        stamps.set(name, stamps.has(name) ? null : ts);
      }
      // Do not keep request URLs, function arguments or raw stack traces.
      if (ph === 'M' && name === 'thread_name') raw.push({pid,tid,ts,ph,name,args:{name:e.args?.name}});
      else if (ph === 'B' || ph === 'E' || isMark ||
          (ph === 'X' && (dur >= 1000 || (dur > 0 && overlaps(ts,ts+dur))))) {
        raw.push({pid,tid,ts,dur,ph,name,cat});
      }
    },
    finish({k, start, end, loss = false, timedOut = false, previous, expected, errorCode}) {
      const names = extractThreadNames(raw);
      const key = targets.size === 1 ? targets.values().next().value : null;
      const [pid,tid] = key ? key.split(':').map(Number) : [null,null];
      const a = stamps.get(marker), b = stamps.get(endMarker);
      const boundsVerified = Number.isFinite(a) && a > 0 && Number.isFinite(b) && b > a;
      const targetMissing = (continuous && !boundsVerified) || !Number.isInteger(pid) || !Number.isInteger(tid) ||
        (names.has(key) && names.get(key) !== 'CrRendererMain') ||
        !!(expected && (pid !== expected.targetPid || tid !== expected.targetTid));
      if (!targetMissing) names.set(key, 'CrRendererMain');
      let first = Infinity, last = -Infinity;
      // Metadata often has ts=0. Never use it, other threads or wall clock
      // timestamps to bridge a gap between trace recording windows.
      const matching = targetMissing ? [] : raw.filter(e => {
        if (e.pid !== pid || e.tid !== tid || e.ph === 'M' || !Number.isFinite(e.ts) || e.ts <= 0) return false;
        first = Math.min(first, e.ts);
        last = Math.max(last, e.ts + (e.ph === 'X' ? e.dur : 0));
        return e.name !== marker && e.name !== endMarker;
      });
      if (continuous && !targetMissing) { first = a; last = b; }
      const minTsSec = first < last ? first / 1e6 : null;
      const maxTsSec = first < last ? last / 1e6 : null;
      const gapFromPrevMs = Number.isFinite(previous?.maxTsSec) && minTsSec != null
        ? Number(((minTsSec - previous.maxTsSec) * 1000).toFixed(3)) : null;
      const spans = normalizeTraceSpans(matching, names).filter(s =>
        s.durMs >= 1 || (s.durMs > 0 && overlaps(s.startSec * 1e6, s.endSec * 1e6)));
      const meta = { k, start, end, minTsSec, maxTsSec, gapFromPrevMs, rawNonNetlogCount: count,
        keptSpans: spans.length, loss: loss || timedOut, timedOut, targetPid: pid, targetTid: tid,
        targetMissing, errorCode, continuous, boundsVerified };
      if (continuous) meta.markers = [marker,endMarker].map(id =>
        !stamps.has(id) ? 'missing' : Number.isFinite(stamps.get(id)) ? 'seen' : 'invalid');
      if (continuous && (targetMissing || !spans.length)) {
        meta.loss = true;
        meta.errorCode ??= targetMissing ? 'TRACE_MARKER_MISMATCH' : 'TRACE_SPANS_MISSING';
      }
      const browserThreads = continuous ? browserWindowSummaries(raw, names, focus, meta) : [];
      raw.length = 0;
      return continuous ? {meta, spans, browserThreads} : {meta, spans};
    },
  };
}

// The command acknowledgement can time out too. Bound both steps together,
// and always disarm the watchdog after a successful capture.
export async function finishTrace(client, complete, timeoutMs, signal) {
  let timer;
  try {
    await Promise.race([
      (async () => { await client.send('Tracing.end', {}, { timeoutMs, signal }); await complete; })(),
      new Promise((_,reject) => { timer = setTimeout(() => reject(Object.assign(Error('Incomplete trace'), {code:'TRACE_TIMEOUT'})), timeoutMs); }),
    ]);
    return {};
  } catch (error) {
    const timedOut = error.code === 'TRACE_TIMEOUT' || error.code === 'CDP_TIMEOUT' || error.name === 'TimeoutError';
    return { loss: true, timedOut, errorCode: error.code ?? (timedOut ? 'TRACE_TIMEOUT' : 'TRACE_END_FAILED') };
  } finally { clearTimeout(timer); }
}
