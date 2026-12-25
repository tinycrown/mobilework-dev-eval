// Post-processing only. Keep the CDP monotonic clock throughout; observedAt is
// the observer's receive time and wallTime is only for matching external logs.
const SUMMARY = '/workspace/:id/deliverables-summary';
const REPLY = '/workspace/:id/mobilecoder/permission/:id/reply';
const streaming = new Set(['/workspace/:id/mobilecoder/event', '/activity/stream', '/venusguard/api/v1/host/stream']);
const finite = Number.isFinite;
const round = n => Math.round(n * 1000) / 1000;
const nonnegative = n => finite(n) && n >= 0 ? n : null;
const diff = (a,b) => finite(a) && finite(b) ? nonnegative(round(a - b)) : null;
const elapsed = (start,end) => finite(start) && finite(end) ? nonnegative(round((end - start) * 1000)) : null;
const key = e => JSON.stringify([e.requestId,e.hop ?? 0]);
const isSummary = r => r.route === SUMMARY;
const isOptions = r => r.method === 'OPTIONS';
const isApproval = r => r.route === REPLY && r.method === 'POST';

function phases(rec) {
  const {request, response, extra, end, cache} = rec;
  const fromCache = !!(cache || response?.fromCache || response?.fromServiceWorker);
  const t = fromCache ? null : response?.timing;
  // CDP ExtraInfo may arrive before requestWillBeSent, and for a canceled
  // request may be the only timing data. It does not prove anything was sent.
  const requestTime = fromCache ? null : nonnegative(t?.requestTime) ?? nonnegative(extra?.connectTiming?.requestTime);
  const beforeRequestMs = elapsed(request.timestamp,requestTime);
  const beforeSendMs = nonnegative(t?.sendStart);
  const sendEnd = nonnegative(t?.sendEnd);
  const sendTick = finite(requestTime) && finite(beforeSendMs) ? requestTime + beforeSendMs / 1000 : null;
  const httpStatus = response?.httpStatus ?? null;
  const connectionId = !fromCache && response?.connectionId > 0 ? response.connectionId : null;
  const protocol = fromCache ? null : response?.protocol ?? null;
  const socketKey = connectionId !== null && request.originKey != null
    ? JSON.stringify([request.originKey,connectionId]) : null;
  const failed = end?.kind === 'failed';
  const canceled = failed && (end.canceled === true || end.errorCode === 'ERR_ABORTED');
  const sse = !isOptions(request) && (request.resourceType === 'EventSource' ||
    streaming.has(request.route) || request.route.endsWith('/event-stream'));
  return {
    requestId: request.requestId, hop: request.hop ?? 0, originKey: request.originKey ?? null,
    workspaceId: request.workspaceId ?? null, permissionId: request.permissionId ?? null,
    method: request.method, route: request.route, timestamp: request.timestamp, wallTime: request.wallTime ?? null,
    initiatorRequestId: request.initiatorRequestId ?? null, seq: request.seq ?? 0, sse,
    httpStatus, failed, canceled, errorCode: end?.errorCode ?? null, open: !end,
    ...(request.providerView&&{providerView:request.providerView}),
    ...(end?.kind==='finished'&&finite(end.encodedDataLength)&&{encodedBytes:end.encodedDataLength}),
    responseTick: response?.timestamp ?? null, endTick: end?.timestamp ?? null, sendTick,
    elapsedMs: elapsed(request.timestamp,end?.timestamp),
    responseMs: elapsed(request.timestamp,response?.timestamp),
    beforeRequestMs, beforeSendMs, toSendMs: elapsed(request.timestamp,sendTick),
    tcpConnectMs: diff(nonnegative(t?.connectEnd),nonnegative(t?.connectStart)),
    dnsMs: diff(nonnegative(t?.dnsEnd),nonnegative(t?.dnsStart)),
    sendMs: diff(sendEnd,beforeSendMs),
    waitHeadersMs: diff(nonnegative(t?.receiveHeadersStart),sendEnd),
    receiveHeadersMs: diff(nonnegative(t?.receiveHeadersEnd),nonnegative(t?.receiveHeadersStart)),
    timingSource: finite(t?.requestTime) && t.requestTime >= 0 ? 'response' : finite(requestTime) ? 'extra' : null,
    preflightRequestId: null, beforePreflightMs: null, preflightMs: null, toSendOutsidePreflightMs: null,
    protocol, connectionId, socketKey,
    connectionReused: !fromCache && typeof response?.connectionReused === 'boolean' ? response.connectionReused : null,
    fromCache
  };
}

// Correlate by CDP initiatorRequestId only. Repeated operations on the same
// URL may have different preflights, or a browser cache hit / no preflight.
function pairPreflights(rows) {
  const parents = Map.groupBy(rows.filter(r=>!isOptions(r)), r=>r.requestId);
  for (const pre of rows) {
    if (!isOptions(pre) || !pre.initiatorRequestId || pre.originKey == null) continue;
    const candidates = parents.get(pre.initiatorRequestId)?.filter(p =>
      p.originKey === pre.originKey && p.route === pre.route && p.workspaceId === pre.workspaceId &&
      p.permissionId === pre.permissionId && (!finite(p.endTick) || p.endTick >= pre.timestamp));
    if (candidates?.length !== 1) continue;
    const parent = candidates[0];
    parent.preflightCount = (parent.preflightCount ?? 0) + 1;
    parent.preflightRequestId = parent.preflightCount === 1 ? pre.requestId : null;
    parent.beforePreflightMs = parent.preflightCount === 1 ? elapsed(parent.timestamp,pre.timestamp) : null;
    parent.preflightMs = parent.preflightCount === 1 ? pre.elapsedMs : null;
    parent.toSendOutsidePreflightMs = null;
    if (parent.preflightCount !== 1 || !finite(parent.toSendMs) || !finite(pre.elapsedMs)) continue;
    const overlap = elapsed(Math.max(pre.timestamp,parent.timestamp),Math.min(pre.endTick,parent.sendTick)) ?? 0;
    parent.toSendOutsidePreflightMs = diff(parent.toSendMs,overlap);
  }
}

function requestsFrom(events) {
  const records = new Map();
  for (const e of events) {
    if (e?.requestId == null || !['request','response','extra','cache','finished','failed'].includes(e.kind)) continue;
    const id = key(e);
    const record = records.get(id) ?? {};
    if (e.kind === 'finished' || e.kind === 'failed') record.end = e;
    else record[e.kind] = e;
    records.set(id,record);
  }
  const rows = [...records.values()].filter(r => finite(r.request?.timestamp) && typeof r.request.route === 'string')
    .map(phases).sort((a,b)=>a.timestamp-b.timestamp || a.seq-b.seq);
  pairPreflights(rows);
  measureSixOverlap(rows);
  return rows;
}

const timings = ['elapsedMs','responseMs','beforeRequestMs','beforeSendMs','toSendMs','sendMs',
  'waitHeadersMs','receiveHeadersMs','beforePreflightMs','preflightMs','toSendOutsidePreflightMs','tcpConnectMs','dnsMs'];

function distribution(rows, field) {
  const a = rows.map(r=>r[field]).filter(finite).sort((x,y)=>x-y);
  const rank = p => a[Math.ceil(a.length * p)-1] ?? null;
  return {count:a.length, p50:rank(0.5), p95:rank(0.95), max:a.at(-1) ?? null};
}

function describe(rows) {
  const n = test => rows.filter(test).length;
  const finiteRequests = rows.filter(r=>!r.sse);
  return {
    requests:rows.length, responses:n(r=>finite(r.httpStatus)), httpErrors:n(r=>r.httpStatus >= 400),
    failed:n(r=>r.failed), canceled:n(r=>r.canceled), open:n(r=>r.open), streams:n(r=>r.sse),
    canceledWithoutResponse:n(r=>r.canceled && r.httpStatus == null),
    cached:n(r=>r.fromCache), withPreflight:n(r=>r.preflightCount > 0),
    workspaceCount:new Set(rows.map(r=>r.workspaceId).filter(Boolean)).size,
    ...Object.fromEntries(timings.map(field=>[field,distribution(finiteRequests,field)]))
  };
}

function connections(rows) {
  const known = rows.filter(r=>r.socketKey !== null);
  return {
    protocols:Object.fromEntries([...Map.groupBy(rows.filter(r=>r.protocol),r=>r.protocol)].map(([k,a])=>[k,a.length])),
    distinct:known.length ? new Set(known.map(r=>r.socketKey)).size : null,
    identified:known.length, reused:rows.filter(r=>r.connectionReused === true).length,
    fresh:rows.filter(r=>r.connectionReused === false).length
  };
}

// Request lifetime includes CORS and browser work. Many outstanding requests
// can share a socket or have no socket yet. Separately count observed HTTP/1.x
// transfer intervals using only responses with both a send time and a socket ID.
function http1(r) {
  return r.socketKey !== null && /^http\/1\.[01]$/i.test(r.protocol) &&
    finite(r.sendTick) && r.sendTick >= r.timestamp && (!finite(r.endTick) || r.sendTick < r.endTick);
}


// Integrate observed same-origin HTTP/1.x activity over each pre-send window.
// For a canceled request lacking sendStart, only a whole-attempt comparison is
// possible. Never infer that the canceled request did or did not get a socket.
function measureSixOverlap(rows) {
  const groups = Map.groupBy(rows,r=>r.originKey);
  for (const group of groups.values()) {
    const edges = [], sockets = new Map(), baseline = new Map();
    const measured = group.some(http1);
    for (const r of group) {
      r.observedSixWindowMs = r.observedSixBusyMs = r.observedSixBasis = null;
      if (!measured || r.fromCache) continue;
      if (http1(r)) {
        edges.push([r.sendTick,1,r]);
        if (finite(r.endTick)) edges.push([r.endTick,-1,r]);
      }
      const stop = r.sendTick ?? (r.canceled ? r.endTick : null);
      if (!finite(stop) || stop < r.timestamp) continue;
      r.observedSixBasis = finite(r.sendTick) ? 'until-send' : 'until-cancel';
      r.observedSixWindowMs = elapsed(r.timestamp,stop);
      edges.push([r.timestamp,2,r],[stop,3,r]);
    }
    let previous = 0, busy = 0;
    for (const [now,kind,r] of edges.sort((a,b)=>a[0]-b[0] || a[1]-b[1])) {
      if (sockets.size >= 6) busy += now - previous;
      previous = now;
      if (kind === 2) baseline.set(r,busy);
      else if (kind === 3) {
        r.observedSixBusyMs = elapsed(baseline.get(r),busy);
        baseline.delete(r);
      } else {
        const weight = (sockets.get(r.socketKey) ?? 0) + kind;
        if (weight) sockets.set(r.socketKey,weight);
        else sockets.delete(r.socketKey);
      }
    }
  }
}

function concurrency(rows, start, end) {
  const weights = new Map(), edges = [];
  let total=0, streams=0, options=0, summaryGet=0, summaryOptions=0;
  const peaks = {peakInFlight:0, peakOptions:0, peakSse:0, peakSummaryGet:0, peakSummaryOptions:0,
    peakObservedHttp1Connections:null};
  for (const r of rows) {
    const until = Math.min(end, r.endTick ?? Infinity);
    if (Math.max(r.timestamp,start) >= until) continue;
    edges.push([Math.max(r.timestamp,start),1,r], [until,-1,r]);
    if (http1(r) && r.sendTick < until)
      edges.push([Math.max(start,r.sendTick),1,r,true],[until,-1,r,true]);
  }
  for (const [,delta,r,wire] of edges.sort((a,b)=>a[0]-b[0] || a[1]-b[1])) {
    if (wire) {
      const next = (weights.get(r.socketKey) ?? 0) + delta;
      if (next) weights.set(r.socketKey,next);
      else weights.delete(r.socketKey);
      peaks.peakObservedHttp1Connections = Math.max(peaks.peakObservedHttp1Connections ?? 0,weights.size);
      continue;
    }
    total += delta;
    if (r.sse) streams += delta;
    if (isOptions(r)) options += delta;
    if (isSummary(r) && isOptions(r)) summaryOptions += delta;
    if (isSummary(r) && r.method === 'GET') summaryGet += delta;
    peaks.peakInFlight = Math.max(peaks.peakInFlight,total);
    peaks.peakOptions = Math.max(peaks.peakOptions,options);
    peaks.peakSummaryGet = Math.max(peaks.peakSummaryGet,summaryGet);
    peaks.peakSummaryOptions = Math.max(peaks.peakSummaryOptions,summaryOptions);
    peaks.peakSse = Math.max(peaks.peakSse,streams);
  }
  return peaks;
}

function snapshot(active, r, current) {
  if (r.originKey == null) return null;
  const same = [...active].filter(x=>x.originKey === r.originKey);
  const pending = x => !finite(x.responseTick) || x.responseTick > r.timestamp;
  const waiting3s = x => pending(x) && r.timestamp - x.timestamp >= 3;
  const workspace = r.workspaceId ?? current;
  const inWorkspace = x => x.workspaceId === workspace && !isOptions(x);
  const sockets = new Set(same.filter(x=>http1(x) && x.sendTick <= r.timestamp).map(x=>x.socketKey));
  return {
    total:same.length, sse:same.filter(x=>x.sse).length, options:same.filter(isOptions).length,
    summaryGet:same.filter(x=>isSummary(x) && x.method==='GET').length,
    summaryOptions:same.filter(x=>isSummary(x) && isOptions(x)).length,
    workspace:workspace ? same.filter(inWorkspace).length : null,
    workspaceWaiting3s:workspace ? same.filter(x=>inWorkspace(x) && waiting3s(x)).length : null,
    pendingHeaders:same.filter(pending).length, waiting3s:same.filter(waiting3s).length,
    observedHttp1Connections:sockets.size || null
  };
}

function details(rows, current, start, probeRoute) {
  const active = new Set(), approvals=[], probes=[];
  const edges = [];
  for (const r of rows) {
    if (finite(r.endTick) && r.endTick > r.timestamp) edges.push([r.endTick,0,r]);
    edges.push([r.timestamp,1,r]);
  }
  for (const [,add,r] of edges.sort((a,b)=>a[0]-b[0] || a[1]-b[1] || a[2].seq-b[2].seq)) {
    if (!add) {
      active.delete(r);
      continue;
    }
    const probe = !isOptions(r) && (probeRoute === r.route || probeRoute === r.method + ' ' + r.route);
    if (r.timestamp >= start && (isApproval(r) || probe)) {
      const {socketKey, seq, ...values} = r;
      const row = {...values,inFlight:snapshot(active,r,current)};
      if (isApproval(r)) approvals.push(row);
      if (probe) probes.push(row);
    }
    if (!finite(r.endTick) || r.endTick > r.timestamp) active.add(r);
  }
  return {approvals,probes};
}


// Only approvals have a high-cardinality key present on both sides.
// Never bind a service log solely by approximate times, route or ordering.
function linkApprovals(all, serverEvents, tolerance) {
  const byApproval = r => JSON.stringify([r.permissionId,r.workspaceId ?? null]);
  const clients = Map.groupBy(all.filter(isApproval),byApproval);
  const servers = Map.groupBy((serverEvents ?? []).filter(isApproval),byApproval);
  for (const [id, attempts] of clients) {
    const logs = servers.get(id) ?? [];
    const windows = attempts.map(r=>{
      const start = finite(r.wallTime) && r.wallTime > 0 ? r.wallTime * 1000 : null;
      const end = finite(start) && finite(r.elapsedMs) ? start + r.elapsedMs : null;
      return {r,start,end};
    });
    for (const w of windows) {
      const {r,start,end} = w;
      Object.assign(r,{serverDurationMs:null, serverStartMs:null, serverEndMs:null, serverStatus:null});
      if (serverEvents == null) r.serverMatch = 'not-captured';
      else if (!r.permissionId || !finite(start) || !finite(end)) r.serverMatch = 'incomplete-client';
      else if (!logs.length) r.serverMatch = 'unobserved';
      else if (windows.some(x=>x!==w && (!finite(x.start) ||
        x.start - tolerance <= end + tolerance && (!finite(x.end) || x.end + tolerance >= start - tolerance))))
        r.serverMatch = 'ambiguous-attempts';
      else if (logs.some(x=>!finite(x.serverEndMs) || nonnegative(x.durationMs) === null))
        r.serverMatch = 'invalid-server-time';
      else {
        const candidates = logs.filter(x=>x.serverEndMs >= start - tolerance && x.serverEndMs <= end + tolerance);
        if (!candidates.length) r.serverMatch = 'outside-window';
        else if (candidates.length !== 1) r.serverMatch = 'ambiguous-logs';
        else {
          const log = candidates[0];
          const handlerStart = log.serverEndMs - log.durationMs;
          // A late completion from a previous attempt may appear in a later
          // window. Check both ends and never use stdout observation time.
          if (handlerStart < start - tolerance) r.serverMatch = 'outside-window';
          else if (finite(r.httpStatus) && finite(log.status) && r.httpStatus !== log.status)
            r.serverMatch = 'status-conflict';
          else Object.assign(r,{serverMatch:'matched',serverDurationMs:log.durationMs,
            serverStartMs:handlerStart,serverEndMs:log.serverEndMs,serverStatus:log.status ?? null});
        }
      }
    }
  }
}

function serverSummary(events, all, opt, tolerance, approvals) {
  const summarize = group => ({
    requests:group.length, httpErrors:group.filter(x=>x.status >= 400).length,
    durationMs:distribution(group.filter(x=>!streaming.has(x.route) && nonnegative(x.durationMs)!==null),'durationMs')
  });
  const offset = all.find(x=>finite(x.wallTime) && x.wallTime > 0);
  const epoch = tick => finite(tick) && offset ? (offset.wallTime + tick - offset.timestamp)*1000 : null;
  const ticks = events.filter(e=>finite(e.timestamp)).map(e=>e.timestamp);
  const first = ticks.reduce((a,b)=>Math.min(a,b),Infinity);
  const last = ticks.reduce((a,b)=>Math.max(a,b),-Infinity);
  const startMs = opt.serverStartMs ?? epoch(opt.startTick ?? first) ?? events.find(x=>x.kind==='start')?.wallTime*1000;
  const endMs = opt.serverEndMs ?? (finite(opt.endTick) ? epoch(opt.endTick) :
    (events.findLast(x=>x.kind==='end')?.wallTime*1000 || epoch(last)));
  const valid = finite(startMs) && finite(endMs) && endMs > startMs;
  const group = valid ? opt.serverEvents.filter(e=>finite(e.serverEndMs) && e.serverEndMs >= startMs &&
    e.serverEndMs < endMs && typeof e.route === 'string') : [];
  return {
    startMs:valid ? startMs : null, endMs:valid ? endMs : null, clockToleranceMs:tolerance,
    overall:summarize(group), summaryGet:summarize(group.filter(x=>isSummary(x) && x.method==='GET')),
    summaryOptions:summarize(group.filter(x=>isSummary(x) && isOptions(x))),
    options:summarize(group.filter(isOptions)), permissions:summarize(group.filter(isApproval)),
    workspaceList:summarize(group.filter(x=>x.method==='GET' && x.route==='/workspaces')),
    byRoute:Object.fromEntries([...Map.groupBy(group,r=>r.method+' '+r.route)].map(([k,rs])=>[k,summarize(rs)])),
    approvalMatches:Object.fromEntries([...Map.groupBy(approvals,r=>r.serverMatch)].map(([k,rs])=>[k,rs.length])),
    note:'服务端汇总按处理结束时间落窗，涵盖服务进程收到的请求。审批仅按同工作区、同审批 ID 的独立 POST 时间窗关联。缺少日志不证明请求未到达。'
  };
}

function prepare(events,opt) {
  const {workspaceId,originKey,startTick,endTick,probeRoute,serverEvents} = opt;
  const start = finite(startTick) ? startTick : -Infinity;
  const end = finite(endTick) ? endTick : Infinity;
  const tolerance = nonnegative(opt.clockToleranceMs) ?? 25;
  const all = requestsFrom(events);
  linkApprovals(all,serverEvents,tolerance);
  const timeline = all.filter(r=>(originKey == null || r.originKey === originKey) &&
    r.timestamp < end && (r.timestamp >= start || !finite(r.endTick) || r.endTick > start));
  const rows = timeline.filter(r=>r.timestamp >= start);
  const permissionRows = rows.filter(isApproval);
  const candidates = new Set(permissionRows.map(r=>r.workspaceId).filter(Boolean));
  const current = workspaceId ?? (candidates.size === 1 ? [...candidates][0] : null);
  return {start,end,all,timeline,rows,current,permissionRows,tolerance,probeRoute};
}

export function networkRequestPhases(events, options = {}) {
  const {rows} = prepare(events,options);
  return rows.map(({socketKey,seq,...r})=>r);
}

// Window membership uses the start of each request. Keep the final outcome
// even if it arrives later, and include earlier open requests in concurrency.
export function analyzeNetworkTimeline(events, options = {}) {
  const {start,end,all,timeline,rows,current,permissionRows,tolerance,probeRoute} = prepare(events,options);
  const {originKey,serverEvents} = options;
  const other = rows.filter(r=>r.workspaceId === current && !isSummary(r) && !isOptions(r) && !isApproval(r) && !r.sse);
  const byRoute = list => Object.fromEntries([...Map.groupBy(list,r=>r.method+' '+r.route)]
    .map(([label,rs])=>[label,describe(rs)]));
  return {
    workspaceId:current, originKey:originKey ?? null, overall:describe(rows),
    summaryGet:describe(rows.filter(r=>isSummary(r) && r.method==='GET')),
    summaryOptions:describe(rows.filter(r=>isSummary(r) && isOptions(r))),
    workspaceList:describe(rows.filter(r=>r.route === '/workspaces' && r.method==='GET')),
    permissions:describe(permissionRows), options:describe(rows.filter(isOptions)),
    messageConflicts:rows.filter(r=>r.route==='/workspace/:id/sessions/:id/messages'&&r.method==='GET'&&r.httpStatus===409).length,
    conflictSamples:events.filter(e=>e.kind==='conflict'&&rows.some(r=>r.requestId===e.requestId&&r.hop===(e.hop??0)&&r.httpStatus===409))
      .map(e=>({requestId:e.requestId,workspaceId:e.workspaceId,code:e.code,causeCode:e.causeCode})),
    workspaceOther:current ? describe(other) : null, workspaceByRoute:current ? byRoute(other) : null,
    byRoute:byRoute(rows), concurrency:concurrency(timeline,start,end), connections:connections(rows),
    byOrigin:Object.fromEntries([...Map.groupBy(timeline.filter(r=>r.originKey != null),r=>r.originKey)]
      .map(([origin,list])=>[origin,{...connections(list.filter(r=>r.timestamp>=start)),...concurrency(list,start,end)}])),
    ...details(timeline,current,start,probeRoute),
    server:serverEvents == null ? null : serverSummary(events,all,options,tolerance,permissionRows),
    notes:[
      '时间单位 ms。elapsedMs 统计收到结束或失败事件的请求，responseMs 是 CDP responseReceived 事件延迟。延迟分位数排除 SSE。',
      'beforeRequestMs 从请求事件到 requestTime，beforeSendMs 从 requestTime 到 sendStart，toSendMs 包含这两段。发送前可能包括预检、调度、连接等开销。',
      'preflightMs 只认 initiatorRequestId 关联。toSendOutsidePreflightMs 仅扣除已关联预检与发送前时段的重叠。',
      'waitHeadersMs 从 sendEnd 到 receiveHeadersStart，包含传输及对端等待。未收到响应且无 timing 时保留缺测。',
      'observedSixBusyMs 为同源 HTTP/1.x 至少 6 个连接 ID 的传输区间重叠时长。until-send 截至发送，until-cancel 覆盖整段取消请求。',
      '在途数包含预检与原请求。HTTP/1.x 连接并发仅按有 sendStart、协议和连接 ID 的请求估计，无法证明连接池饱和。'
    ]
  };
}
