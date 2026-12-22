import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {connectSocket,loopbackUrl} from './lib-cdp.mjs';
import {continuousTraceConfig,continuousTraceSession} from './continuous-trace.mjs';
import {createSocketLifecycleTracker} from './socket-lifecycle.mjs';
import {routeMeta} from './network-timeline.mjs';

const route = '/workspace/:id/mobilecoder/event';
const isStream = r => r.method === 'GET' && r.route === route && r.workspaceId;
const ms = tick => Math.round(tick * 1000);

// Keep only the bindings for workspace streams on the verified local service.
// The Chromium trace is browser-wide. Never save raw events, URLs or headers.
export async function startCleanupTrace(config, runtime, origin, signal) {
  if (!runtime?.pid || !/^(electron-dev|mw-eval-ladder-.+)$/.test(path.basename(runtime.userDataDir ?? '')))
    throw Error('QA profile required');
  const base = loopbackUrl(config.cdpUrl);
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(5000)]);
  const version = await fetch(new URL('/json/version',base),{signal:deadline,redirect:'error'});
  if (!version.ok) throw Error('No version');
  const url = loopbackUrl((await version.json()).webSocketDebuggerUrl,'ws:');
  if (url.port !== base.port) throw Error('CDP port changed');
  const tracker = createSocketLifecycleTracker({origin:loopbackUrl(origin).origin, routeMeta});
  let invalid = false;
  const trace = continuousTraceSession(continuousTraceConfig({bufferMb:128}),events=>{
    try { for (const e of events) if (e.cat==='netlog') tracker.observeEvent(e); }
    catch { invalid = true; }
  });
  const socket = await connectSocket(url.href,trace.observe,deadline);
  const start = Date.now();
  try { await trace.start(socket,deadline); }
  catch (error) { socket.close(); throw error; }
  return async dir => {
    const end = Date.now();
    try {
      const result = await trace.stop(socket,30000);
      const loss = invalid || result.loss;
      const records = [...tracker.flushWindow(1,{start,end,loss}),...tracker.flushAllRemaining(1,{loss})];
      const bindings = [];
      for (const record of records) {
        if (record.kind !== 'socket-lifecycle') continue;
        for (const b of record.bindings.filter(isStream)) {
          const last = record.bindings.at(-1) === b;
          bindings.push({workspaceId:b.workspaceId,socket:record.socket,source:b.source,
            bound:b.boundAt, cancel:b.cancelAt, release:b.inUseEndAt,
            stillBound:last && record.openAtStop === true && !record.closedAt && b.inUseEndAt == null});
        }
      }
      const meta = {start,end,status:loss?'incomplete':'complete',events:result.events,
        peakFill:result.peakFill,loss,bindings:bindings.length,file:'cleanup-sockets.json'};
      await writeFile(path.join(dir,meta.file),JSON.stringify({meta,bindings},null,2),{flag:'wx',mode:0o600});
      return {meta,bindings};
    } finally { socket.close(); }
  };
}

function streamRows(events) {
  const streams = new Map();
  for (const event of events) {
    if (!isStream(event)) continue;
    const key = [event.originKey,event.requestId,event.hop].join('/');
    if (event.kind==='request') streams.set(key,{request:event});
    const stream = streams.get(key);
    if (!stream) continue;
    if (event.kind==='response' && event.httpStatus===200 && event.eventStream!==false &&
        !event.fromCache && !event.fromServiceWorker && !event.redirect)
      stream.response = event;
    if (['finished','failed'].includes(event.kind)) stream.end = event;
  }
  return [...streams.values()].filter(s=>Number.isFinite(s.response?.wallTime));
}

// CDP wall time and NetLog wall time need not have the same clock. Match by
// monotonic interval, service workspace, and socket. Never use a request end
// to infer SOCKET_IN_USE:e. Reopening on another socket is a separate event.
function describeStream({request,response,end}, trace, until, receipt, gap) {
  const connectedAt = ms(response.wallTime);
  const endedAt = Number.isFinite(end?.wallTime) && ms(end.wallTime)<=until ? ms(end.wallTime) : null;
  const row = {requestId:request.requestId,connectionId:response.connectionId,protocol:response.protocol,
    connectedAt,endedAt,endKind:endedAt==null?null:end.kind,slot:'unknown'};
  if (gap || trace?.meta.status!=='complete' || trace.meta.loss || trace.meta.start>ms(request.wallTime) ||
      response.protocol!=='http/1.1' || !Number.isFinite(request.timestamp) || !Number.isFinite(response.timestamp)) return row;
  const candidates = trace.bindings.filter(b=>b.workspaceId===request.workspaceId &&
    b.socket===response.connectionId && b.bound>=request.timestamp && b.bound<=response.timestamp &&
    (b.release==null || b.release>=response.timestamp));
  if (candidates.length!==1) return row;
  const b=candidates[0];
  row.source=b.source;
  if (Number.isFinite(b.release)) {
    row.releaseAt = ms(response.wallTime + (b.release - response.timestamp));
    row.slot = row.releaseAt<=until?'released':'unknown';
    if (row.releaseAt<receipt.deleteStartedAt) row.releaseBeforeDeleteMs=receipt.deleteStartedAt-row.releaseAt;
    else row.releaseFromDeleteMs=row.releaseAt-receipt.deleteStartedAt;
  } else if (b.stillBound && endedAt===null && connectedAt<=until) row.slot='held-at-stop';
  return row;
}

export function auditCleanupStreams(history, events, trace, closeTime, gap=false) {
  const streams = streamRows(events ?? []);
  const until = Math.min(closeTime,trace?.meta.end ?? closeTime);
  for (const entry of history) {
    if (!entry.verifiedAt) continue;
    entry.sse = [];
    for (const receipt of entry.receipts ?? []) {
      if (receipt.status!=='removed') continue;
      const all = streams.filter(s=>s.request.workspaceId===receipt.id && ms(s.response.wallTime)<=until)
        .map(s=>describeStream(s,trace,until,receipt,gap));
      // Budget suspension can retire the transport before its registration is
      // deleted. Preserve those bindings, including any with missing evidence.
      const previousStreams = [], rows = [];
      for (const row of all) {
        const prior = row.endedAt!==null && row.endedAt<receipt.deleteStartedAt &&
          (row.releaseAt==null || row.releaseAt<receipt.deleteStartedAt);
        (prior ? previousStreams : rows).push(row);
      }
      const countAt = t => all.filter(r=>r.connectedAt<=t && (r.endedAt===null || r.endedAt>t)).length;
      const incomplete = gap || !events || !Number.isFinite(receipt.deleteStartedAt) ||
        receipt.deleteStartedAt>entry.verifiedAt || until<entry.verifiedAt;
      let state = 'unknown';
      if (!incomplete && all.length) {
        if (all.some(r=>r.slot==='held-at-stop')) state='held-at-stop';
        else if (all.every(r=>r.slot==='released' && r.endedAt!=null))
          state=all.every(r=>r.releaseAt<receipt.deleteStartedAt) ? 'released-before-cleanup' : 'released';
      }
      entry.sse.push({workspaceId:receipt.id,state,until,observedMs:Math.max(0,until-entry.verifiedAt),
        before:incomplete?null:countAt(receipt.deleteStartedAt),after:incomplete?null:countAt(entry.verifiedAt),
        atStop:incomplete?null:countAt(until),reopened:rows.filter(r=>r.connectedAt>entry.verifiedAt).length,
        previous:previousStreams.length,previousStreams,streams:rows});
    }
  }
}
