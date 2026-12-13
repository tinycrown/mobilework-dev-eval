// V8 Profiler.stop times and deltas are microseconds. CDP Network and
// Performance.Timestamp use seconds. Verify both ends before joining clocks.
const finite = Number.isFinite;
const ms = seconds => Math.round(seconds * 1e6) / 1000;
const ratio = n => Math.round(n * 10000) / 10000;
const pseudoFrames = new Set(['(root)', '(program)', '(idle)', '(garbage collector)']);
const limits = { minimumSamples: 5, minimumCoverage: 0.8, minimumValidShare: 0.9 };

function verifyClock(profile, bracket) {
  const { beforeStartSec: a, afterStartSec: b, beforeStopSec: c, afterStopSec: d } = bracket ?? {};
  const startSec = finite(profile?.startTime) ? profile.startTime / 1e6 : null;
  const endSec = finite(profile?.endTime) ? profile.endTime / 1e6 : null;
  const valid = [a, b, c, d, startSec, endSec].every(finite) &&
    a <= b && b <= c && c <= d && startSec < endSec;
  // Allow only microsecond rounding. Never estimate an offset by sliding the
  // profile onto an approval window or interpolating the bracket midpoint.
  const startOutsideMs = valid ? ms(Math.max(a - startSec, startSec - b, 0)) : null;
  const endOutsideMs = valid ? ms(Math.max(c - endSec, endSec - d, 0)) : null;
  return {
    aligned: valid && startOutsideMs <= 0.001 && endOutsideMs <= 0.001,
    startSec, endSec, startOutsideMs, endOutsideMs,
    startBracketMs: valid ? ms(b - a) : null, stopBracketMs: valid ? ms(d - c) : null,
  };
}

function publicFrame(frame) {
  const name = frame.functionName;
  const functionName = !name ? '(anonymous)' :
    pseudoFrames.has(name) || (typeof name === 'string' && name.length <= 96 &&
      /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name)) ? name : '(redacted)';
  let script = null;
  if (typeof frame.url === 'string' && !/^(?:data|blob|javascript):/i.test(frame.url)) {
    const file = frame.url.split(/[?#]/, 1)[0].split(/[\\/]/).at(-1);
    if (/^[\w$-][\w$.-]{0,119}\.(?:[cm]?js|jsx?|tsx?|vue|wasm)$/i.test(file)) script = file;
  }
  const location = n => Number.isSafeInteger(n) && n >= 0 ? n + 1 : null;
  return { functionName, script, line: location(frame.lineNumber), column: location(frame.columnNumber) };
}

// V8's first node is the root. Broken or cyclic parent chains cannot identify
// a stack. Only resolve nodes actually sampled within an approval window.
function stackReader(nodes) {
  const root = nodes[0]?.id;
  const frames = new Map(), parent = new Map(), invalid = new Set(), cache = new Map();
  for (const node of nodes) {
    if (!Number.isSafeInteger(node?.id)) continue;
    if (frames.has(node.id)) invalid.add(node.id);
    if (node.callFrame) frames.set(node.id, node.callFrame);
    if (!Array.isArray(node.children)) continue;
    for (const child of node.children) {
      if (parent.has(child) && parent.get(child) !== node.id) invalid.add(child);
      parent.set(child, node.id);
    }
  }
  return id => {
    if (cache.has(id)) return cache.get(id);
    const path = [], seen = new Set();
    for (let n = id; n !== root; n = parent.get(n)) {
      if (invalid.has(n) || seen.has(n) || !frames.has(n)) return null;
      seen.add(n);
      path.push(publicFrame(frames.get(n)));
    }
    if (!path.length || invalid.has(root) || !frames.has(root) || parent.has(root)) return null;
    const stack = path.reverse();
    cache.set(id, stack);
    return stack;
  };
}

function increment(map, item) {
  const key = JSON.stringify(item);
  const row = map.get(key) ?? { ...item, samples: 0 };
  row.samples++;
  map.set(key, row);
}

function rank(stacks) {
  const leaves = new Map(), ancestors = new Map(), paths = new Map();
  for (const frames of stacks) {
    increment(leaves, frames.at(-1));
    const seen = new Set();
    for (const frame of frames.slice(0, -1)) {
      const key = JSON.stringify(frame);
      if (!seen.has(key)) increment(ancestors, frame);
      seen.add(key);
    }
    // Limit the serialized path, never the ancestor counts.
    increment(paths, { frames: frames.slice(-16), omittedAncestors: Math.max(0, frames.length - 16) });
  }
  const top = map => [...map.values()].sort((a, b) => b.samples - a.samples).slice(0, 10)
    .map(row => ({ ...row, share: ratio(row.samples / stacks.length) }));
  return { topLeaves: top(leaves), topAncestors: top(ancestors), topStacks: top(paths) };
}

export function analyzeApprovalProfile(profile, focusWindows, bracket) {
  const clock = verifyClock(profile, bracket);
  const { samples, timeDeltas, nodes } = profile ?? {};
  const rows = [], intervals = [];
  let valid = Array.isArray(samples) && Array.isArray(timeDeltas) && Array.isArray(nodes) &&
    samples.length === timeDeltas.length && nodes.length > 0;
  if (valid && clock.aligned) {
    let tick = profile.startTime;
    for (let i = 0; i < samples.length; i++) {
      if (!finite(timeDeltas[i])) { valid = false; break; }
      tick += timeDeltas[i];
      if (tick < profile.startTime || tick > profile.endTime) { valid = false; break; }
      rows.push({ tick, id: samples[i] });
    }
    // A negative delta may occur between adjacent V8 samples. Accumulate in
    // original order first, then sort the reconstructed absolute sample ticks.
    rows.sort((a, b) => a.tick - b.tick);
    for (let i = 1; i < rows.length; i++) {
      const gap = rows[i].tick - rows[i - 1].tick;
      if (gap > 0) intervals.push(gap);
    }
    intervals.sort((a, b) => a - b);
  }
  const medianUs = intervals[Math.floor(intervals.length / 2)] ?? null;
  const readStack = valid && clock.aligned ? stackReader(nodes) : null;

  function analyze(win) {
    const startSec = finite(win?.startSec) ? win.startSec : null;
    const endSec = finite(win?.endSec) ? win.endSec : null;
    const id = typeof win?.id === 'string' && /^[\w.:-]{1,160}$/.test(win.id) ? win.id : null;
    const out = {
      id, startSec, endSec, windowMs: null, sampleCount: 0, validSamples: 0, coverageRatio: null,
      maxGapMs: null, topLeaves: [], topAncestors: [], topStacks: [],
    };
    if (startSec == null || endSec == null || endSec <= startSec) return { ...out, status: 'invalid-window' };
    out.windowMs = ms(endSec - startSec);
    if (!clock.aligned) return { ...out, status: 'clock-mismatch' };
    if (!valid) return { ...out, status: 'invalid-profile' };
    if (startSec < clock.startSec || endSec > clock.endSec) return { ...out, status: 'outside-profile' };
    const start = Math.round(startSec * 1e6), end = Math.round(endSec * 1e6);
    if (end <= start) return { ...out, status: 'insufficient-samples' };
    // Coverage is the union of local neighborhoods of valid samples. A large
    // sampling outage must not be attributed to the next CPU stack.
    const radius = Math.min(5000, (medianUs ?? 0) * 1.5);
    const stacks = [];
    let last = start, maxGap = 0, covered = 0, right = start;
    for (const { tick, id } of rows) {
      if (tick >= end) break;
      if (tick < start) continue;
      out.sampleCount++;
      const stack = readStack(id);
      if (!stack) continue;
      stacks.push(stack);
      maxGap = Math.max(maxGap, tick - last);
      last = tick;
      const next = Math.min(end, tick + radius);
      covered += Math.max(0, next - Math.max(right, tick - radius));
      right = next;
    }
    const coverage = covered / (end - start);
    out.validSamples = stacks.length;
    out.maxGapMs = Math.max(maxGap, end - last) / 1000;
    out.coverageRatio = ratio(coverage);
    if (stacks.length < limits.minimumSamples) return { ...out, status: 'insufficient-samples' };
    if (coverage < limits.minimumCoverage || stacks.length / out.sampleCount < limits.minimumValidShare)
      return { ...out, status: 'low-coverage' };
    return { ...out, status: 'ok', ...rank(stacks) };
  }

  return {
    clockAligned: clock.aligned, clock, sampleCount: Array.isArray(samples) ? samples.length : 0,
    medianIntervalMs: medianUs == null ? null : medianUs / 1000, limits: { ...limits },
    windows: Array.isArray(focusWindows) ? focusWindows.map(analyze) : [],
  };
}
