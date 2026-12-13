import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNetworkTimeline, networkRequestPhases } from '../src/network-analysis.mjs';

const summary = '/workspace/:id/deliverables-summary';
const permission = '/workspace/:id/mobilecoder/permission/:id/reply';
const request = (requestId,timestamp,route,opts={}) =>
  ({requestId,timestamp,kind:'request',method:'GET',route,originKey:'origin-1',...opts});
const approval = (id,when) => request(id,when,permission,{method:'POST',permissionId:'per_A',workspaceId:'ws_1'});
const done = (requestId,timestamp,hop=0) => ({kind:'finished',requestId,timestamp,hop});
const failure = (requestId,timestamp) => ({kind:'failed',requestId,timestamp,errorCode:'ERR_ABORTED',canceled:true});
const received = (requestId,timestamp,opts={}) =>
  ({kind:'response',requestId,timestamp,httpStatus:200,protocol:'http/1.1',connectionId:9,connectionReused:true,...opts});

test('CDP offsets and preflight intervals stay separate from wire response time',()=>{
  const req = approval('p',10);
  const events = [
    req,
    {...req,requestId:'options',timestamp:10.01,method:'OPTIONS',initiatorRequestId:'p'},
    received('options',10.19,{httpStatus:204,connectionId:7}),done('options',10.21),
    received('p',10.5,{timing:{requestTime:10.22,sendStart:50,sendEnd:55,
      receiveHeadersStart:260,receiveHeadersEnd:270}}),
    done('p',10.57)
  ];
  const frozen = Object.freeze(events.map(e=>Object.freeze(e)));
  const result = analyzeNetworkTimeline(frozen);
  const a = result.approvals[0];
  assert.equal(a.beforeRequestMs,220);
  assert.equal(a.beforeSendMs,50);
  assert.equal(a.toSendMs,270);
  assert.equal(a.sendMs,5);
  assert.equal(a.beforePreflightMs,10);
  assert.equal(a.tcpConnectMs,null);
  assert.equal(a.preflightMs,200);
  assert.equal(a.toSendOutsidePreflightMs,70);
  assert.equal(a.waitHeadersMs,205);
  assert.equal(a.receiveHeadersMs,10);
  assert.equal(a.responseMs,500);
  assert.equal(a.elapsedMs,570);
  assert.equal(result.permissions.withPreflight,1);
  assert.equal(result.options.requests,1);
  assert.equal(result.permissions.requests,1);
  assert.equal(result.connections.distinct,2);
  assert.equal(result.connections.reused,2);
  assert.equal(result.byOrigin['origin-1'].peakObservedHttp1Connections,1);
  assert.deepEqual(result.permissions.responseMs,{count:1,p50:500,p95:500,max:500});
});

test('failed and unacknowledged requests do not imply zero service time or a successful send',()=>{
  const result=analyzeNetworkTimeline([
    {kind:'extra',requestId:'p',connectTiming:{requestTime:1.01}},
    approval('p',1),
    {...approval('unlinked',1.2),method:'OPTIONS',initiatorRequestId:'other'},done('unlinked',1.4),
    failure('p',4.2),approval('q',6),
    received('q',6.4,{timing:{requestTime:6,sendStart:-1,sendEnd:-1,receiveHeadersStart:-1}}),
    failure('q',6.6),approval('open',7)
  ]);
  const [aborted,noTiming,open] = result.approvals;
  assert.equal(aborted.beforeRequestMs,10);
  assert.equal(aborted.timingSource,'extra');
  assert.equal(aborted.errorCode,'ERR_ABORTED');
  assert.equal(aborted.elapsedMs,3200);
  assert.equal(aborted.preflightMs,null);
  for (const row of [aborted,noTiming,open]) {
    assert.equal(row.toSendMs,null);
    assert.equal(row.waitHeadersMs,null);
    assert.equal(row.sendMs,null);
  }
  assert.equal(result.permissions.open,1);
  assert.equal(result.permissions.responses,1);
  assert.equal(result.permissions.failed,2);
  assert.equal(result.permissions.canceled,2);
  assert.equal(result.permissions.canceledWithoutResponse,1);
  assert.equal(result.permissions.responseMs.p95,400);
  assert.equal(result.permissions.waitHeadersMs.p95,null);
  assert.equal(result.permissions.elapsedMs.count,2);
  assert.equal(result.concurrency.peakObservedHttp1Connections,null);
});

test('in-flight work is scoped by origin, includes prior starts but excludes later work and exhausted requests',()=>{
  const events=[
    request('foreign',0.1,summary,{originKey:'origin-2',workspaceId:'ws_2'}),
    request('sse',1,'/activity/stream'),received('sse',1.1,{timing:{requestTime:1,sendStart:5}}),
    request('other',1.2,'/workspace/:id/mobilecoder/config',{workspaceId:'ws_1'}),
    request('summary',1.7,summary,{workspaceId:'ws_2'}),
    request('opt',1.8,summary,{method:'OPTIONS',workspaceId:'ws_2',initiatorRequestId:'summary'}),
    request('fast',2,'/workspaces'),done('fast',4),
    approval('p',5),failure('p',8.05),
    received('opt',6.7,{connectionId:10,timing:{requestTime:1.81,sendStart:50}}),
    done('opt',6.8),done('summary',7),done('other',7),
    request('later',7,'/workspaces'),received('later',7.1),done('later',7.2)
  ];
  const result=analyzeNetworkTimeline(events,{startTick:5,endTick:7});
  assert.deepEqual(result.approvals[0].inFlight,{
    total:4,sse:1,summaryGet:1,summaryOptions:1,options:1,workspace:1,
    workspaceWaiting3s:1,pendingHeaders:3,waiting3s:3,observedHttp1Connections:2
  });
  assert.equal(result.overall.requests,1);
  assert.equal(result.approvals[0].elapsedMs,3050);
  assert.equal(result.concurrency.peakInFlight,6);
  assert.equal(result.byOrigin['origin-1'].peakInFlight,5);
  assert.equal(result.concurrency.peakObservedHttp1Connections,2);
  const full=analyzeNetworkTimeline(events,{originKey:'origin-1',probeRoute:'GET /workspaces'});
  assert.equal(full.summaryGet.requests,1);
  assert.equal(full.summaryOptions.requests,1);
  assert.equal(full.workspaceList.requests,2);
  assert.equal(full.workspaceList.responses,1);
  assert.equal(full.workspaceOther.requests,1);
  assert.equal(full.overall.streams,1);
  assert.equal(full.probes.length,2);
  assert.equal(full.byRoute['GET /activity/stream'].responseMs.count,0);
});

test('redirects are separate attempts, cache and h2 do not inflate HTTP/1.x occupancy',()=>{
  const result=analyzeNetworkTimeline([
    request('w',1,'/workspaces'),received('w',1.1,{httpStatus:301,protocol:'h2',
      timing:{requestTime:1,sendStart:10}}),done('w',1.1),
    request('w',1.1,'/workspaces',{hop:1}),{kind:'cache',requestId:'w',hop:1},
    received('w',1.2,{hop:1,timing:{requestTime:1.1,sendStart:5}}),done('w',1.2,1),
    request('b',1.25,summary,{workspaceId:'ws_3'}),
    {...request('pre',1.3,summary,{workspaceId:'ws_4'}),method:'OPTIONS',initiatorRequestId:'b'},
    done('pre',1.5),done('b',1.6)
  ],{probeRoute:'/workspaces'});
  assert.equal(result.workspaceList.requests,2);
  assert.equal(result.workspaceList.cached,1);
  assert.equal(result.workspaceList.toSendMs.count,1);
  assert.equal(result.probes[1].toSendMs,null);
  assert.equal(result.probes[1].inFlight.total,0);
  assert.equal(result.summaryGet.preflightMs.count,0);
  assert.equal(result.concurrency.peakObservedHttp1Connections,null);
  assert.equal(result.connections.protocols.h2,1);
  assert.equal(result.workspaceOther,null);
});

const serverApproval = (serverEndMs, durationMs, extra = {}) => ({
  method:'POST',route:permission,permissionId:'per_A',workspaceId:'ws_1',status:200,serverEndMs,durationMs,...extra
});

test('service summary uses end wall time, not observer time; distinct attempts require exact approval matches',()=>{
  const events=[
    {...approval('first',1),wallTime:101},failure('first',4),
    {...approval('second',6),wallTime:106},received('second',6.3),done('second',6.35)
  ];
  const serverEvents = [
    serverApproval(102000,40,{method:'OPTIONS'}),
    serverApproval(102000,40,{permissionId:'per_other'}),
    serverApproval(102000,40,{workspaceId:'ws_other'}),
    serverApproval(106360,10,{observedAt:120000}),
    {method:'GET',route:'/workspaces',serverEndMs:99999,durationMs:10},
    {method:'GET',route:'/workspaces',serverEndMs:105000,durationMs:0},
    {method:'GET',route:summary,serverEndMs:106000,durationMs:12},
    {method:'GET',route:summary,observedAt:105001,durationMs:996}
  ];
  const options={serverEvents,serverStartMs:101000,serverEndMs:107000};
  const r=analyzeNetworkTimeline(events,options);
  assert.equal(r.server.overall.requests,6);
  assert.equal(r.server.clockToleranceMs,25);
  assert.equal(r.server.workspaceList.durationMs.max,0);
  assert.equal(r.server.summaryGet.durationMs.max,12);
  assert.equal(r.server.options.requests,1);
  assert.equal(r.approvals[0].serverMatch,'outside-window');
  assert.equal(r.approvals[0].serverDurationMs,null);
  assert.equal(r.approvals[1].serverMatch,'matched');
  assert.equal(r.approvals[1].serverDurationMs,10);
  assert.equal(r.approvals[1].serverStartMs,106350);
  assert.equal(r.approvals[1].serverEndMs,106360);
  assert.equal(r.approvals[1].serverStatus,200);
  const strict=networkRequestPhases(events,{...options,clockToleranceMs:0});
  assert.equal(strict[1].serverMatch,'outside-window');
  assert.equal(strict[1].serverDurationMs,null);
});

test('same-ID overlap, conflicting records and late completions stay unknown',()=>{
  const events=[{...approval('p',1),wallTime:11},failure('p',4)];
  const when = serverEvents=>networkRequestPhases(events,{serverEvents})[0];
  assert.equal(when(undefined).serverMatch,'not-captured');
  assert.equal(when([]).serverMatch,'unobserved');
  assert.equal(when([serverApproval(undefined,1,{observedAt:12000})]).serverMatch,'invalid-server-time');
  assert.equal(when([serverApproval(14200,1000)]).serverMatch,'outside-window');
  assert.equal(when([serverApproval(13200,3200)]).serverMatch,'outside-window');
  assert.equal(when([serverApproval(12000,99),serverApproval(13000,98)]).serverMatch,'ambiguous-logs');
  const both=[...events,{...approval('q',3),wallTime:13},done('q',6)];
  const view=networkRequestPhases(both,{startTick:3,serverEvents:[serverApproval(13500,10)]});
  assert.equal(view.length,1);
  assert.equal(view[0].serverMatch,'ambiguous-attempts');
  assert.equal(view[0].serverDurationMs,null);
});

test('six-connection overlap integrates only distinct HTTP/1.x transfers on the probe origin',()=>{
  const stream = (id,socket,start,end,originKey='origin-1')=>[
    request(id,start,'/activity/stream',{originKey}),
    received(id,start+0.01,{connectionId:socket,timing:{requestTime:start,sendStart:0}}),
    done(id,end)
  ];
  const events=[
    ...[1,2,3,4,5].flatMap(n=>stream('s'+n,n,1,9)),
    ...stream('same',2,1,9),
    ...stream('elsewhere',6,1,9,'origin-2'),
    ...stream('sixth',6,3,4),...stream('replacement',7,5,7),
    approval('p',2),failure('p',6),
    request('probe',3.8,'/workspaces'),
    received('probe',5.5,{connectionId:7,timing:{requestTime:3.8,sendStart:1600,sendEnd:1601}}),done('probe',5.6)
  ];
  const r=analyzeNetworkTimeline(events,{probeRoute:'/workspaces'});
  assert.equal(r.approvals[0].observedSixBusyMs,2000);
  assert.equal(r.approvals[0].observedSixWindowMs,4000);
  assert.equal(r.approvals[0].observedSixBasis,'until-cancel');
  assert.equal(r.probes[0].observedSixBusyMs,600);
  assert.equal(r.probes[0].observedSixWindowMs,1600);
  assert.equal(r.probes[0].observedSixBasis,'until-send');
  assert.equal(r.byOrigin['origin-1'].peakObservedHttp1Connections,6);
  const [noEvidence] = networkRequestPhases([approval('n',1),failure('n',2)]);
  assert.equal(noEvidence.observedSixBusyMs,null);
});
