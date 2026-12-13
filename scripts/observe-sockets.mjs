// Optional, dedicated lab profile only. Observe Chromium's netlog category
// (and optionally Main Thread / V8 / GC / IPC in the SAME Tracing session via --include-mainthread).
// One physical buffer for the whole case. Drain only after the stop sentinel.
import {continuousTraceConfig,continuousTraceSession,rendererProfiler,connectMainProfiler} from '../src/continuous-trace.mjs';
import path from 'node:path';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {connectSocket,loopbackUrl} from '../src/lib-cdp.mjs';
import {inspectProduct} from '../src/product.mjs';
import {serverApi} from '../src/dev-client.mjs';
import {routeMeta} from '../src/network-timeline.mjs';
import {createSocketLifecycleTracker} from '../src/socket-lifecycle.mjs';
import {analyzeMainThreadTrace} from '../src/mainthread-trace.mjs';
import {createTraceWindow,readApprovalTimeline,summarizeTraceCoverage} from '../src/trace-window.mjs';

const dir=path.resolve(process.argv[2]);
const includeMainThread = process.argv.includes('--include-mainthread');
const timelineIdx = process.argv.indexOf('--timeline');
const timelineFile = timelineIdx >= 0 ? process.argv[timelineIdx + 1] : null;
const q=JSON.parse(fs.readFileSync(path.join(dir,'instance.json'),'utf8'));
const signal=AbortSignal.timeout(40*60000);
const product=await inspectProduct(q,{signal});
if(!product.desktopRuntime || product.desktopRuntime.pid!==q.pid ||
  path.relative(product.desktopRuntime.userDataDir,q.electronUserData) || !path.basename(q.electronUserData).startsWith('mw-eval-ladder-'))throw Error('QA profile mismatch');
const base=loopbackUrl(q.cdpUrl);
const [tabs,version]=await Promise.all(['list','version'].map(key=>fetch(new URL('/json/'+key,base),{signal,redirect:'error'}).then(r=>r.json())));
const targets=tabs.filter(t=>t.type==='page'&&t.url.startsWith(q.rendererOrigin+'/')&&!t.url.includes('overlay.html'));
if (targets.length !== 1) throw Error('QA renderer missing or ambiguous');
const [tab]=targets;
const profileRenderer = process.argv.includes('--profile-renderer');
const profileMain = process.argv.includes('--profile-main');
if (profileMain && !includeMainThread) throw Error('--profile-main requires --include-mainthread');
if (profileRenderer && !includeMainThread) throw Error('--profile-renderer requires --include-mainthread');
const bufferArg = process.argv.indexOf('--trace-buffer-mb');
const config = continuousTraceConfig({includeMainThread,bufferMb:bufferArg >= 0 ? Number(process.argv[bufferArg+1]) : undefined});
const file = name => path.join(dir,name);
const save = (name,value) => fs.writeFileSync(file(name),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
for (const f of ['socket-phases.ndjson','trace-ready.json','trace-buffer.ndjson','stop-tracing'])
  if (fs.existsSync(file(f))) throw Error('Use a fresh trace directory');
const approvals = new Map();
let origin;
const page=await connectSocket(tab.webSocketDebuggerUrl,(method,p)=>{
  if (method!=='Network.requestWillBeSent' || !p.request?.url?.startsWith(origin+'/') ||
      !/\/permission\/[^/]+\/reply(?:\?|$)/.test(p.request.url)) return;
  const seen = performance.timeOrigin + performance.now();
  // An independent observer helps distinguish delayed delivery from evaluator lag.
  approvals.set(p.requestId,{id:p.requestId,method:p.request.method,initiator:p.initiator?.requestId,
    timestamp:p.timestamp,observedMinusWallMs:Number((seen - p.wallTime * 1000).toFixed(3))});
},signal);
let c, output, mainSocket;
try {
  ({origin}=await serverApi(page,signal,6000));
  const tracker=createSocketLifecycleTracker({origin,routeMeta});
  const traceWindow=includeMainThread ? createTraceWindow({continuous:true}) : null;
  const profiler=profileRenderer ? rendererProfiler(page) : null;
  if (profileMain) mainSocket=await connectMainProfiler(
    JSON.parse(fs.readFileSync(file('main-profile-port.json'),'utf8')),q.pid,AbortSignal.timeout(8000));
  const browserProfiler=mainSocket ? rendererProfiler(page,mainSocket) : null;
  const resourceEvents=[];
  const session=continuousTraceSession(config,events=>{
    for (const e of events) {
      if (e.cat==='netlog') tracker.observeEvent(e,1);
      else if (traceWindow) {
        traceWindow.observe(e);
        if (e.name === 'ResourceSendRequest' && approvals.has(e.args?.data?.requestId)) {
          resourceEvents.push({id:e.args.data.requestId,pid:e.pid,tid:e.tid,timestamp:e.ts/1e6});
        }
      }
    }
  },sample=>fs.appendFileSync(file('trace-buffer.ndjson'),JSON.stringify(sample)+'\n'));
  c=await connectSocket(version.webSocketDebuggerUrl,session.observe,signal);
  output=fs.createWriteStream(file('socket-phases.ndjson'),{flags:'wx'});
  let stopping=false;
  const requestStop=()=>{stopping=true;};
  process.once('SIGINT',requestStop);
  process.once('SIGTERM',requestStop);
  if (includeMainThread) await page.send('Network.enable');
  const profiling=await profiler?.start();
  const profilingMain=await browserProfiler?.start();
  const start=Date.now();
  await session.start(c,signal);
  let input={focusWindows:[],timelineStatus:'not-requested'},profile,captureError;
  try {
    // Chromium acknowledges tracing before a cold renderer has necessarily
    // enabled its categories. The runner waits for trace-ready before sending.
    if (traceWindow) await delay(600);
    await traceWindow?.identify(page,signal);
    save('trace-ready.json',{start,profiling,profilingMain,includeMainThread,bufferMb:session.state.bufferMb});
    while (!stopping && !signal.aborted && !session.state.complete && c.healthy &&
           !fs.existsSync(file('stop-tracing'))) await delay(250);
    if (signal.aborted || !c.healthy) captureError='TRACE_INTERRUPTED';
    if (includeMainThread) {
      await traceWindow.identify(page,AbortSignal.timeout(4000),true);
      input=await readApprovalTimeline(timelineFile);
      traceWindow.setFocusWindows(input.focusWindows);
    }
  } catch (err) { captureError=err.code ?? 'TRACE_MARK_FAILED'; }
  const end=Date.now();
  // Read the approval spans before the one final drain so sub-ms events outside
  // those spans never need to be retained. Profiling data stays in memory only.
  if (profiler) profile=await profiler.stop(input.focusWindows);
  const browserProfile=await browserProfiler?.stop(input.focusWindows);
  const result=await session.stop(c);
  if (captureError) {result.loss=true;result.errorCode=captureError;}
  const {focusWindows,timelineStatus}=input;
  const recording={...result,drainMs:Date.now()-end};
  const win=traceWindow?.finish({k:1,start,end,...result});
  const loss=!!(result.loss || win?.meta.loss);
  const records=tracker.flushWindow(1,{start,end,loss});
  const remaining=tracker.flushAllRemaining(1,{loss});
  for (const rows of [records,remaining]) for (const r of rows) output.write(JSON.stringify(r)+'\n');
  save('trace-session.json',{...recording,loss,errorCode:win?.meta.errorCode ?? result.errorCode});
  if (win) {
    const {meta,spans}=win;
    const traceWindows=[meta];
    const target={targetPid:meta.targetPid,targetTid:meta.targetTid};
    fs.writeFileSync(file('trace-windows.ndjson'),JSON.stringify(meta)+'\n',{flag:'wx'});
    const analysis=analyzeMainThreadTrace(loss ? [] : spans,{
      longTaskThresholdMs:50,focusWindows,traceWindows,preNormalized:true,...target,
    });
    if (profile) save('approval-profile.json',profile);
    if (browserProfile) save('main-profile.json',browserProfile);
    save('mainthread-analysis.json',{
      capturedAt:new Date().toISOString(),loss,timelineStatus,...target,recording,
      coverage:summarizeTraceCoverage(traceWindows,analysis.windowCorrelations),
      unresolvedRequests:remaining.filter(r=>r.kind==='request').length,
      unresolvedFromPriorWindows:0,unboundWindows:Number(meta.targetMissing),windowsCaptured:1,
      totalRawNonNetlog:meta.rawNonNetlogCount,keptSpans:spans.length,
      traceWindows,focusWindows,browserThreads:win.browserThreads,independentObserver:[...approvals.values()],
      resourceEvents:resourceEvents.filter(e=>e.pid===meta.targetPid && e.tid===meta.targetTid),analysis,
    });
  }
  console.log('QA trace complete',result.events,'events, peak fill',result.peakFill,'loss',loss);
  if (loss) process.exitCode=2;
} finally {
  mainSocket?.close();
  c?.close();
  page.close();
  output?.end();
}
