import {finishTrace} from './trace-window.mjs';
import {analyzeApprovalProfile} from './approval-profile.mjs';
import {connectSocket,loopbackUrl} from './lib-cdp.mjs';
import {lookupTcpListenerPids} from './platform-process.mjs';

// Never drain/restart while the case is running. If capacity is exhausted,
// retain the start, flag the capture and never infer coverage from wall time.
export function continuousTraceConfig({includeMainThread,bufferMb = 512}) {
  if (!Number.isInteger(bufferMb) || bufferMb < 32 || bufferMb > 1024) throw Error('Expected --trace-buffer-mb 32..1024');
  const includedCategories = ['netlog'];
  if (includeMainThread) includedCategories.push('devtools.timeline','v8.execute','v8.gc','blink.user_timing','toplevel','ipc');
  return {
    transferMode:'ReportEvents',bufferUsageReportingInterval:2000,
    traceConfig:{recordMode:'recordUntilFull',traceBufferSizeInKb:bufferMb * 1024,
      includedCategories,excludedCategories:['*']},
  };
}

export function continuousTraceSession(config, onBatch, onUsage = () => {}) {
  let resolveComplete, started = false, stopping = false;
  const complete = new Promise(resolve => {resolveComplete = resolve;});
  const state = {bufferMb:config.traceConfig.traceBufferSizeInKb/1024,peakFill:null,
    usageReports:0,earlyStop:false,complete:false,loss:false,events:0};
  return {
    state,
    observe(event, args) {
      if (event === 'Tracing.tracingComplete') {
        state.complete = true;
        state.earlyStop = !stopping;
        state.loss ||= !!args.dataLossOccurred || state.earlyStop;
        resolveComplete();
      } else if (event === 'Tracing.bufferUsage') {
        const fill = args.percentFull ?? args.value;
        if (!Number.isFinite(fill)) return;
        state.peakFill = Math.max(fill,state.peakFill ?? 0);
        state.usageReports++;
        state.loss ||= fill >= 1;
        onUsage({at:Date.now(),fill});
      } else if (event === 'Tracing.dataCollected') {
        state.events += args.value.length;
        onBatch(args.value);
      }
    },
    async start(client, signal) {
      if (started) throw Error('Trace already started');
      started = true;
      await client.send('Tracing.start',config,{signal});
    },
    async stop(client, timeoutMs = 150000) {
      if (!started || stopping) throw Error('No active trace');
      stopping = true;
      const result = state.complete ? {errorCode:'TRACE_ENDED_EARLY'} :
        await finishTrace(client,complete,timeoutMs);
      return {...state,...result,loss:state.loss || !!result.loss || !state.complete || !state.events};
    },
  };
}

// One page profiler, aligned with Network.timestamp via monotonic CDP timestamps.
// Discard all raw frames. Profiling failure cannot invalidate network evidence.
export function rendererProfiler(page, target = page) {
  const bracket = {};
  let active = false;
  const now = async () => (await page.send('Performance.getMetrics')).metrics.find(x => x.name === 'Timestamp').value;
  return {
    async start() {
      try {
        await page.send('Performance.enable');
        await target.send('Profiler.enable');
        await target.send('Profiler.setSamplingInterval',{interval:1000});
        bracket.beforeStartSec = await now();
        await target.send('Profiler.start');
        active = true;
        bracket.afterStartSec = await now();
      } catch { active = false; }
      return active;
    },
    async stop(windows) {
      try {
        if (!active) return {status:'start-failed'};
        bracket.beforeStopSec = await now();
        const {profile} = await target.send('Profiler.stop',{},{timeoutMs:45000});
        bracket.afterStopSec = await now();
        return analyzeApprovalProfile(profile,windows,bracket);
      } catch { return {status:'stop-failed'}; }
      finally { await target.send('Profiler.disable',{},{timeoutMs:2000}).catch(()=>{}); }
    },
  };
}

// Only the explicitly instrumented local QA instance is eligible. Check the
// listening process on both sides of discovery. The page clock brackets
// Profiler.start/stop for either process, so unrelated clocks are rejected.
export async function connectMainProfiler({pid,port},expectedPid,signal) {
  if (!Number.isInteger(pid) || pid <= 0 || pid !== expectedPid ||
      !Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid QA profiler binding');
  const check = async () => {
    const owners = await lookupTcpListenerPids(port,signal,{addresses:['127.0.0.1']});
    if (owners.length !== 1 || owners[0] !== pid) throw Error('Main profiler PID mismatch');
  };
  await check();
  const pages = await fetch('http://127.0.0.1:'+port+'/json/list',{signal,redirect:'error'}).then(r=>r.json());
  if (pages.length !== 1 || pages[0].type !== 'node') throw Error('Expected one Node profile target');
  const url = loopbackUrl(pages[0].webSocketDebuggerUrl,'ws:');
  if (url.hostname !== '127.0.0.1' || Number(url.port) !== port) throw Error('Invalid profiler endpoint');
  const socket = await connectSocket(url.href,()=>{},signal);
  try { await check(); return socket; }
  catch (err) { socket.close(); throw err; }
}
