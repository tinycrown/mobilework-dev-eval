// Opt-in diagnostic sidecar for a local QA Vite window, independent of case settlement.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSocket, loopbackUrl } from '../src/lib-cdp.mjs';
import { loadConfig } from '../src/config.mjs';
import { inspectProduct } from '../src/product.mjs';
import { serverApi } from '../src/dev-client.mjs';
import { createNetworkTimeline, routeMeta } from '../src/network-timeline.mjs';
import { continuousTraceConfig, continuousTraceSession } from '../src/continuous-trace.mjs';
import { createSocketLifecycleTracker } from '../src/socket-lifecycle.mjs';
import { registryPath, retentionPath, attachReferenceProbes, readRegistry, parseReferenceEvent } from '../src/workspace-refs.mjs';

const {values} = parseArgs({options:{pid:{type:'string'},config:{type:'string',default:'config.coverage-100.json'},
  'client-root':{type:'string'},output:{type:'string'},seconds:{type:'string',default:'600'}}});
const pid = Number(values.pid), seconds = Number(values.seconds);
if (!Number.isSafeInteger(pid) || pid <= 0 || !values.output || !Number.isInteger(seconds) || seconds < 5 || seconds > 2400)
  throw Error('Use --pid <QA Electron PID> --output <new folder> [--config file] [--client-root path] [--seconds 5..2400]');
const dir = path.resolve(values.output), file = name => path.join(dir,name);
const json = (name,row) => fs.writeFileSync(file(name),JSON.stringify(row,null,2),{mode:0o600});
const append = (name,row) => fs.appendFileSync(file(name),JSON.stringify(row)+'\n',{mode:0o600});
const signal = AbortSignal.timeout(60000);
const config = await loadConfig(values.config,values['client-root'] ? {clientRoot:path.resolve(values['client-root'])} : {});
const product = await inspectProduct(config,{signal});
const binding = product.desktopRuntime;
if (binding?.pid !== pid || !/^(electron-dev|mw-eval-ladder-.+)$/.test(path.basename(binding.userDataDir)))
  throw Error('QA dev profile/PID mismatch');
const cdp = loopbackUrl(config.cdpUrl);
const read = suffix => fetch(new URL(suffix,cdp),{signal,redirect:'error'}).then(r=>r.json());
const tabs = (await read('/json/list')).filter(t=>t.type==='page' && /^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(t.url));
if (tabs.length !== 1 || !/^#\/(workspace\/|session(?:$|\?))/.test(new URL(tabs[0].url).hash)) throw Error('Expected one local workspace page');
const tab = tabs[0], origin = loopbackUrl(tab.url).origin, version = await read('/json/version');
const wsUrl = x => {
  const u = loopbackUrl(x.webSocketDebuggerUrl,'ws:');
  if (u.port !== cdp.port) throw Error('CDP target mismatch');
  return u.href;
};
fs.mkdirSync(path.dirname(dir),{recursive:true});
fs.mkdirSync(dir,{mode:0o700});
const timeline = createNetworkTimeline({dir});
const tag = 'mw12-'+randomUUID(), scripts = [];
let server, page, browser, session, tracker, started, stopping = false, failed = false;
const meta = {pid,commit:product.commit,samples:0,errors:0,refEvents:0,maxGapMs:0,invalidated:false};
function observe(method,p) {
  try {
    if (method === 'Debugger.scriptParsed' && p.url?.startsWith(origin+'/') &&
        [registryPath,retentionPath].includes(new URL(p.url).pathname)) {
      scripts.push({url:p.url,scriptId:p.scriptId,context:p.executionContextId});
      if (started) meta.invalidated = true;
    }
    if (method === 'Runtime.executionContextsCleared' && started) meta.invalidated = true;
    if (method === 'Runtime.consoleAPICalled') {
      const event = parseReferenceEvent(p,tag);
      if (event) { append('reference-events.ndjson',event); meta.refEvents++; }
    }
    if (method === 'Network.requestWillBeSent' && p.request.url.startsWith(server+'/') && !meta.clock)
      meta.clock = {wallTime:p.wallTime,timestamp:p.timestamp};
    timeline.observe(method,p);
  } catch { meta.errors++; }
}
const stop = () => {stopping = true;};
process.on('SIGINT',stop);
process.on('SIGTERM',stop);
try {
  page = await connectSocket(wsUrl(tab),observe,signal);
  const api = await serverApi(page,signal,6000);
  server = api.origin;
  const inv = await api.request('GET','/workspaces');
  const rooms = (inv.items ?? inv.workspaces).filter(w=>/^QA /.test(w.name));
  const allowed = new Set(rooms.map(w=>w.id));
  meta.qaAtStart = rooms.length;
  await page.send('Runtime.enable');
  await page.send('Debugger.enable',{},{timeoutMs:30000});
  const registry = scripts.find(p=>new URL(p.url).pathname===registryPath);
  if (!registry || scripts.length !== 2 || scripts.some(p=>p.context!==registry.context))
    throw Error('Missing or ambiguous Vite registry');
  // Remote object handle only. Reuse the loaded module URL, including its Vite revision.
  const {result} = await page.send('Runtime.evaluate',{contextId:registry.context,
    expression:'import('+JSON.stringify(registry.url)+')',awaitPromise:true,objectGroup:tag});
  if (!result.objectId) throw Error('Registry unavailable');
  let lastMs;
  async function sample() {
    const {result:res,exceptionDetails} = await page.send('Runtime.callFunctionOn',{
      objectId:result.objectId,functionDeclaration:readRegistry.toString(),arguments:[{value:server}],returnByValue:true,
    },{timeoutMs:1800});
    if (exceptionDetails || !res.value) throw Error('Cannot read session registry');
    const snapshot = res.value;
    if (!lastMs && (!allowed.has(snapshot.selected) || !snapshot.entries.length)) throw Error('Select a QA workspace before capture');
    if (lastMs) meta.maxGapMs = Math.max(meta.maxGapMs,snapshot.ms-lastMs);
    lastMs = snapshot.ms;
    append('workspace-refs.ndjson',snapshot);
    meta.samples++;
    return snapshot;
  }
  const initial = await sample();
  meta.budgetPolicy = initial.budget.policy;
  meta.cap = initial.cap;
  meta.probes = await attachReferenceProbes(page,scripts,tag);
  await page.send('Network.enable');
  tracker = createSocketLifecycleTracker({origin:server,routeMeta});
  session = continuousTraceSession(continuousTraceConfig({includeMainThread:false}),
    batch => {for (const e of batch) if (e.cat==='netlog') tracker.observeEvent(e,1);});
  browser = await connectSocket(wsUrl(version),session.observe,signal);
  await session.start(browser,signal);
  started = Date.now();
  meta.start = started;
  json('ready.json',meta);
  console.log('READY',dir);
  while (!stopping && Date.now()-started < seconds*1000 && !fs.existsSync(file('stop-tracing'))) {
    if (!page.healthy || !browser.healthy || meta.invalidated || session.state.complete) {meta.invalidated = true;break;}
    try {await sample();} catch (err) {
      meta.errors++;
      append('sample-gaps.ndjson',{ms:Date.now(),lastMs,reason:err.code==='CDP_TIMEOUT'?'timeout':'unavailable'});
    }
    await delay(500);
  }
} catch (error) {
  failed = true;
  throw error;
} finally {
  meta.end = Date.now();
  try {
    if (started) {
      meta.trace = await session.stop(browser);
      const info = {start:started,end:meta.end,loss:meta.trace.loss};
      const records = [...tracker.flushWindow(1,info),...tracker.flushAllRemaining(1,info)];
      fs.writeFileSync(file('socket-phases.ndjson'),records.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600});
    }
  } finally {
    browser?.close();
    if (page?.healthy) {
      await page.send('Debugger.disable',{},{timeoutMs:3000}).catch(()=>{meta.errors++;});
      await page.send('Runtime.releaseObjectGroup',{objectGroup:tag}).catch(()=>{});
    }
    page?.close();
    meta.timeline = await timeline.close();
    meta.degraded = failed || meta.invalidated || !!meta.errors || !meta.refEvents || !meta.trace?.complete || meta.trace.loss ||
      ['observerErrors','dropped','evicted','writeErrors'].some(key=>meta.timeline[key]>0);
    json('capture.json',meta);
    console.log('END',meta.samples,meta.refEvents,meta.degraded);
  }
}
