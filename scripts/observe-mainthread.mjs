// Dedicated QA lab script: capture bounded Chromium Main Thread / V8 / GC / IPC trace.
// Note: Chromium allows only ONE active Tracing session per browser instance.
// For joint NetLog + MainThread analysis on the same run, use `scripts/observe-sockets.mjs <dir> --include-mainthread`.
// Usage: node scripts/observe-mainthread.mjs <qa-dir> [durationSeconds=15] [--timeline <network-timeline.ndjson>]
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSocket, loopbackUrl } from '../src/lib-cdp.mjs';
import { inspectProduct } from '../src/product.mjs';
import { createTraceWindow, finishTrace, readApprovalTimeline, summarizeTraceCoverage } from '../src/trace-window.mjs';
import {
  analyzeMainThreadTrace,
  createEventLoopLagMonitor,
} from '../src/mainthread-trace.mjs';

const args = process.argv.slice(2);
const dir = path.resolve(args[0]);
const tlIdx = args.indexOf('--timeline');
const timelinePath = tlIdx >= 0 ? path.resolve(args[tlIdx + 1]) : null;
const posDuration = args.find((a, i) => i > 0 && a !== '--timeline' && i !== tlIdx + 1);
const durationSec = Math.max(2, Math.min(60, Number(posDuration ?? 15)));
const q = JSON.parse(await fs.readFile(path.join(dir, 'instance.json'), 'utf8'));
const signal = AbortSignal.timeout((durationSec + 30) * 1000);

const product = await inspectProduct(q, { signal });
if (!product.desktopRuntime || product.desktopRuntime.pid !== q.pid ||
    path.relative(product.desktopRuntime.userDataDir, q.electronUserData) ||
    !path.basename(q.electronUserData).startsWith('mw-eval-ladder-')) {
  throw Error('QA profile mismatch');
}

const base = loopbackUrl(q.cdpUrl);
const version = await fetch(new URL('/json/version', base), { signal, redirect: 'error' }).then(r => r.json());

const tabs = await fetch(new URL('/json/list', base), { signal, redirect: 'error' }).then(r => r.json());
const targets = tabs.filter(t => t.type === 'page' && t.url.startsWith(q.rendererOrigin + '/') && !t.url.includes('overlay.html'));
if (targets.length !== 1) throw Error('QA renderer missing or ambiguous');
const window = createTraceWindow();
let page;
let traceDone;
let dataLoss = false;
const completed = new Promise(resolve => { traceDone = resolve; });
const c = await connectSocket(version.webSocketDebuggerUrl, (event, payload) => {
  if (event === 'Tracing.tracingComplete') {
    dataLoss = Boolean(payload?.dataLossOccurred);
    traceDone?.();
    return;
  }
  if (event === 'Tracing.dataCollected' && Array.isArray(payload?.value)) {
    for (const item of payload.value) window.observe(item);
  }
}, signal);

const elMonitor = createEventLoopLagMonitor({ resolutionMs: 20 });
try {
  page = await connectSocket(targets[0].webSocketDebuggerUrl, () => {}, signal);
  const start = Date.now();
  elMonitor.start();
  await c.send('Tracing.start', {
    categories: '-*,devtools.timeline,v8.execute,v8.gc,blink.user_timing,toplevel,ipc',
    transferMode: 'ReportEvents',
    options: 'record-continuously',
  }, { signal, timeoutMs: 10000 });
  await window.identify(page, signal).catch(() => {});
  const stopFlag = path.join(dir, 'stop-mainthread-trace');
  for (let i = 0; i < durationSec; i += 1) {
    if (await fs.access(stopFlag).then(() => true, () => false)) break;
    await delay(1000, undefined, { signal });
  }
  // A quiet page may have no task above the 1 ms retention threshold.
  await window.identify(page, signal).catch(() => {});
  const result = await finishTrace(c, completed, 15000, signal);
  const observerEventLoopLag = elMonitor.stop();
  dataLoss ||= !!result.loss;
  const {meta, spans} = window.finish({ k: 1, start, end: Date.now(), ...result, loss: dataLoss });
  const {focusWindows, timelineStatus} = await readApprovalTimeline(timelinePath);
  const analysis = analyzeMainThreadTrace(dataLoss ? [] : spans, {
    focusWindows, traceWindows: [meta], targetPid: meta.targetPid, targetTid: meta.targetTid, preNormalized: true,
  });
  const report = {
    capturedAt: new Date().toISOString(),
    durationSec,
    dataLoss,
    rawEventCount: meta.rawNonNetlogCount,
    traceWindows: [meta],
    coverage: summarizeTraceCoverage([meta], analysis.windowCorrelations),
    timelineStatus,
    observerEventLoopLag,
    note: 'observerEventLoopLag 仅反映独立观察进程，实际网络采集进程延迟见 network-timeline.ndjson 结尾的 nodeEventLoopLag。',
    focusWindows,
    analysis,
  };
  const outFile = path.join(dir, 'mainthread-analysis.json');
  await fs.writeFile(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log('Main thread trace saved:', outFile, 'mainLongTasks:', analysis.longTaskCount, 'focusWindows:', focusWindows.length);
} finally {
  elMonitor.stop();
  page?.close();
  c.close();
}
