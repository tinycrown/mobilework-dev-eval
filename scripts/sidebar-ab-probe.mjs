// Dedicated QA lab A/B script: compare renderer main-thread long tasks and authenticated
// GET /workspaces sentinel latency with left sidebar expanded vs collapsed.
// Note: GET /workspaces sentinel is a controlled render/network probe, NOT a substitute for approval POST.
// Usage: node scripts/sidebar-ab-probe.mjs <qa-dir> [pairs=4] [expectedWorkspaceCount]
// Use an idle session page. Count includes the default and current workspaces.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSocket, evaluate, loopbackUrl } from '../src/lib-cdp.mjs';
import { inspectProduct } from '../src/product.mjs';
import { serverApi } from '../src/dev-client.mjs';
import { createEventLoopLagMonitor, summarizeSidebarAB } from '../src/mainthread-trace.mjs';
import { expectedWorkspaces, leftSidebarState, withSidebarRestored } from '../src/sidebar-probe-checks.mjs';

const dir = path.resolve(process.argv[2]);
const pairs = Number(process.argv[3] ?? 4);
if (!Number.isInteger(pairs) || pairs < 1 || pairs > 10) throw Error('对照组数须为 1–10 的整数');
const expectedCount = process.argv[4] == null ? null : Number(process.argv[4]);
const q = JSON.parse(await fs.readFile(path.join(dir, 'instance.json'), 'utf8'));
const signal = AbortSignal.timeout(180_000);

const product = await inspectProduct(q, { signal });
if (!product.desktopRuntime || product.desktopRuntime.pid !== q.pid ||
    path.relative(product.desktopRuntime.userDataDir, q.electronUserData) ||
    !path.basename(q.electronUserData).startsWith('mw-eval-ladder-')) {
  throw Error('QA profile mismatch');
}

const cdp = loopbackUrl(q.cdpUrl);
const tabs = await fetch(new URL('/json/list', cdp), { signal, redirect: 'error' }).then(r => r.json());
const pages = tabs.filter(t => t.type === 'page' && t.url.startsWith(q.rendererOrigin + '/') && !t.url.includes('overlay.html'));
if (pages.length !== 1) throw Error('QA window tab missing or ambiguous');
const [tab] = pages;

let probeUrl = null;
const requests = [];
const client = await connectSocket(tab.webSocketDebuggerUrl, (method, p) => {
  if (method === 'Network.requestWillBeSent' && probeUrl && p.request?.url === probeUrl) {
    requests.push({ method: p.request.method, id: p.requestId, initiator: p.initiator?.requestId, ts: p.timestamp });
  }
}, signal);

const evalFn = (fn, ...args) => evaluate(client, `(${fn.toString()})(...${JSON.stringify(args)})`, {
  signal,
  timeoutMs: 15000,
  awaitPromise: true,
});

try {
  await client.send('Network.enable', {}, { signal, timeoutMs: 5000 });
  const api = await serverApi(client, signal, 8000);
  const initialSidebarState = await evalFn(leftSidebarState);
  const ids = expectedWorkspaces(await api.request('GET', '/workspaces'), expectedCount);

  async function runOneRound(state, roundIndex) {
    await evalFn(leftSidebarState, state);
    await delay(300, undefined, { signal });
    const tag = `ab_${roundIndex}_${Date.now()}`;
    requests.length = 0;
    probeUrl = api.origin + '/workspaces?probeTag=' + tag;
    const elMonitor = createEventLoopLagMonitor({ resolutionMs: 20 });
    let nodeEventLoopLag;
    elMonitor.start();
    const probe = await evalFn(async (origin, probeTag, expectedIds, desired) => {
      const b = await window.__MOBILEWORK_ELECTRON__.invokeDesktop('mobileworkServerInfo').catch(e =>
        /not implemented/i.test(String(e?.diagnosticMessage || e?.message || ''))
          ? window.__MOBILEWORK_ELECTRON__.invokeDesktop('openworkServerInfo')
          : Promise.reject(e)
      );
      if (document.hidden || new URL(b.baseUrl).origin !== origin) {
        return { valid: false, error: 'window-hidden-or-origin-mismatch' };
      }
      const headers = {
        Authorization: 'Bearer ' + (b.ownerToken || b.clientToken),
        'X-MW-Registry-Epoch': b.lease?.registryEpoch ?? '',
      };
      const longTasks = [];
      let obs;
      if (typeof PerformanceObserver !== 'undefined') {
        try {
          obs = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) longTasks.push(Number(entry.duration.toFixed(3)));
          });
          obs.observe({ entryTypes: ['longtask'] });
        } catch { /* unsupported */ }
      }
      const unchanged = () => {
        const slots = document.querySelectorAll('[data-slot="sidebar"][data-side="left"][data-state]');
        return !document.hidden && slots.length === 1 && slots[0].dataset.state === desired;
      };
      try {
        if (!unchanged()) return { valid: false, error: 'sidebar-state-changed' };
        const t0 = performance.now();
        const res = await fetch(`${origin}/workspaces?probeTag=${encodeURIComponent(probeTag)}`, {
          headers,
          signal: AbortSignal.timeout(12000),
          redirect: 'error',
        });
        const elapsed = Number((performance.now() - t0).toFixed(3));
        if (res.status !== 200) return { valid: false, httpStatus: res.status };
        const body = await res.json();
        const items = body?.items ?? body?.workspaces;
        await new Promise(r => setTimeout(r, 100));
        const received = Array.isArray(items) ? items.map(item => item?.id).sort() : [];
        const sameInventory = received.length === expectedIds.length && received.every((id, i) => id === expectedIds[i]);
        const stable = unchanged();
        return {
          valid: sameInventory && stable,
          error: !stable ? 'sidebar-state-changed' : !sameInventory ? 'workspace-inventory-changed' : undefined,
          httpStatus: res.status,
          workspaceCount: received.length,
          rendererFetchMs: elapsed,
          longTaskCount: longTasks.length,
          longTaskMaxMs: longTasks.length ? Math.max(...longTasks) : 0,
        };
      } finally { obs?.disconnect(); }
    }, api.origin, tag, ids, state).finally(() => {
      probeUrl = null;
      nodeEventLoopLag = elMonitor.stop();
    });
    if (!probe.valid) {
      throw Error(`侧栏对照第 ${roundIndex + 1} 轮请求无效：HTTP ${probe.httpStatus ?? 'error'} ${probe.error ?? ''}`);
    }
    const gets = requests.filter(r => r.method === 'GET');
    const pre = requests.filter(r => r.method === 'OPTIONS');
    const paired = gets.length === 1 && pre.length === 1 && gets[0].id &&
      pre[0].initiator === gets[0].id && pre[0].ts >= gets[0].ts;
    return {
      round: roundIndex + 1,
      sidebarState: state,
      probeKind: 'GET /workspaces sentinel',
      ...probe,
      prePreflightMs: paired ? Number(((pre[0].ts - gets[0].ts) * 1000).toFixed(3)) : null,
      nodeEventLoopLag,
    };
  }

  const samples = await withSidebarRestored(initialSidebarState, async () => {
    const results = [];
    for (let i = 0; i < pairs; i += 1) {
      const order = i % 2 === 0 ? ['expanded', 'collapsed'] : ['collapsed', 'expanded'];
      for (const state of order) results.push(await runOneRound(state, results.length));
    }
    return results;
  }, initial => evaluate(client, `(${leftSidebarState})(${JSON.stringify(initial)})`, {
    awaitPromise: true, timeoutMs: 5000, signal: AbortSignal.timeout(5000),
  }));
  const summary = summarizeSidebarAB(samples);
  const outFile = path.join(dir, 'sidebar-ab.json');
  await fs.writeFile(outFile, JSON.stringify({ pairs, initialSidebarState, restored: true, expectedWorkspaceCount: ids.length, samples, summary }, null, 2) + '\n', 'utf8');
  console.log('Sidebar A/B saved:', outFile, JSON.stringify(summary.comparison));
} finally {
  client.close();
}
