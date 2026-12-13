import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTraceWindow, finishTrace, readApprovalTimeline, summarizeTraceCoverage } from '../src/trace-window.mjs';
import { analyzeMainThreadTrace, buildApprovalFocusWindows } from '../src/mainthread-trace.mjs';

function emit(window,pid,tid,ts) {
  const send = e => window.observe({pid,tid,...e});
  send({ph:'M',ts:0,name:'thread_name',args:{name:'CrRendererMain'}});
  send({ph:'R',ts,name:window.marker,cat:'blink.user_timing'});
  send({ph:'X',ts:ts+1000,dur:5000,name:'FunctionCall',cat:'v8.execute'});
}

test('trace window keeps late QA events past 250k, excluding metadata and unrelated renderer clocks',()=>{
  const w = createTraceWindow();
  const noise = {ph:'I',ts:3,pid:11,tid:21};
  for(let i=0;i<250001;i++) w.observe(noise);
  w.observe({ph:'M',ts:0,pid:22,tid:23,name:'thread_name',args:{name:'CrRendererMain'}});
  w.observe({ph:'X',ts:500000,dur:3000000,pid:22,tid:23,name:'MajorGC'});
  emit(w,11,21,1000000);
  const {meta,spans}=w.finish({k:2,previous:{maxTsSec:0.9}});
  assert.equal(meta.rawNonNetlogCount,250006);
  assert.equal(meta.gapFromPrevMs,100);
  assert.equal(meta.maxTsSec,1.006);
  assert.equal(meta.targetPid,11);
  assert.equal(spans.length,1);
  assert.equal(spans[0].category,'v8_js');
  const a=analyzeMainThreadTrace(spans,{preNormalized:true,traceWindows:[meta],focusWindows:[
    {id:'gap',startSec:.95,endSec:.951},{id:'qa',startSec:1.002,endSec:1.004},
  ]});
  assert.equal(a.windowCorrelations[0].accountedTotalMs,null);
  assert.equal(a.windowCorrelations[1].accountedTotalMs,2);
  assert.deepEqual(summarizeTraceCoverage([meta],a.windowCorrelations),{
    approvals:{full:1,partial:0,missing:1,unknown:0},gapCount:1,totalGapMs:100,unusableWindows:0,
  });
});

test('trace window rejects absent, conflicting or replaced QA page markers',()=>{
  const missing=createTraceWindow();
  assert.equal(missing.finish({k:1}).meta.targetMissing,true);
  const conflict=createTraceWindow();
  emit(conflict,11,21,1000000);
  emit(conflict,12,21,1000000);
  assert.equal(conflict.finish({k:1}).meta.targetMissing,true);
  const replaced=createTraceWindow();
  emit(replaced,11,22,1000000);
  const result=replaced.finish({k:2,expected:{targetPid:11,targetTid:21}});
  assert.equal(result.meta.targetMissing,true);
  assert.deepEqual(result.spans,[]);
});

test('end acknowledgement timeout and missing tracingComplete preserve prior attribution only',async()=>{
  const blocked=new Promise(()=>{});
  for(const send of [()=>blocked,()=>Promise.resolve(),()=>Promise.reject(Object.assign(Error(),{code:'CDP_TIMEOUT'}))]) {
    const result=await finishTrace({send},blocked,20);
    assert.ok(result.loss && result.timedOut);
    const traceWindows=[{minTsSec:1,maxTsSec:2},{minTsSec:2,maxTsSec:3,...result}];
    const events=[{ph:'M',name:'thread_name',pid:1,tid:1,args:{name:'CrRendererMain'}},
      {ph:'X',name:'RunTask',ts:1100000,dur:120000,pid:1,tid:1}];
    const out=analyzeMainThreadTrace(events,{traceWindows,focusWindows:[
      {startSec:1.1,endSec:1.2},{startSec:2.3,endSec:2.4}]});
    assert.deepEqual(out.windowCorrelations.map(x=>x.accountedTotalMs),[100,null]);
  }
  assert.deepEqual(await finishTrace({send:async()=>{}},Promise.resolve(),100),{});
});

test('approval timeline preserves complete rows on interrupted capture and flags unavailable input',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mw-trace-'));
  try {
    const file=join(dir,'timeline.ndjson');
    assert.equal((await readApprovalTimeline(file)).timelineStatus,'missing');
    const post={kind:'request',route:'/permission/:id/reply',method:'POST',timestamp:4,requestId:'1.2'};
    const options={...post,method:'OPTIONS',timestamp:4.25,requestId:'p',initiatorRequestId:'1.2'};
    await writeFile(file,[JSON.stringify(options),JSON.stringify(post),'{"partial"'].join('\n'));
    const out=await readApprovalTimeline(file);
    assert.equal(out.timelineStatus,'incomplete');
    assert.deepEqual(out.focusWindows.map(w=>w.id),['1.2']);
  }finally{await rm(dir,{recursive:true,force:true});}
});

function mark(w, name, ts, pid = 11, tid = 21) {
  w.observe({ pid, tid, ts, name, ph: 'R', cat: 'blink.user_timing' });
}

test('continuous tracing uses start and end marks on one target to bound coverage', () => {
  const w = createTraceWindow({ continuous: true });
  emit(w, 11, 21, 1_000_000);
  w.observe({ pid: 12, tid: 22, ts: 1_000_000, ph: 'X', dur: 60_000_000, name: 'MajorGC' });
  mark(w, w.endMarker, 41_000_000);
  const { meta, spans } = w.finish({ k: 1, expected: { targetPid: 11, targetTid: 21 } });
  assert.equal(meta.continuous, true);
  assert.equal(meta.boundsVerified, true);
  assert.equal(meta.targetMissing, false);
  assert.equal(meta.loss, false);
  assert.deepEqual([meta.targetPid, meta.targetTid], [11, 21]);
  assert.deepEqual([meta.minTsSec, meta.maxTsSec], [1, 41]);
  assert.deepEqual(spans.map(s => s.name), ['FunctionCall']);
});

test('continuous tracing rejects absent, duplicate, reversed and cross-renderer marks', () => {
  for (const scenario of ['no-start', 'no-end', 'duplicate-start', 'duplicate-end', 'reversed', 'pid-change', 'tid-change']) {
    const w = createTraceWindow({ continuous: true });
    if (scenario !== 'no-start') mark(w, w.marker, 1_000_000);
    w.observe({ pid: 11, tid: 21, ts: 1_050_000, ph: 'X', dur: 20_000, name: 'RunTask' });
    if (scenario === 'duplicate-start') mark(w, w.marker, 1_100_000);
    if (scenario === 'duplicate-end') mark(w, w.endMarker, 1_900_000);
    if (scenario !== 'no-end') {
      mark(w, w.endMarker, scenario === 'reversed' ? 900_000 : 2_000_000,
        scenario === 'pid-change' ? 12 : 11, scenario === 'tid-change' ? 22 : 21);
    }
    const { meta, spans } = w.finish({ k: 1 });
    assert.equal(meta.loss, true, scenario);
    assert.equal(meta.targetMissing, true, scenario);
    assert.equal(meta.errorCode, 'TRACE_MARKER_MISMATCH', scenario);
    assert.deepEqual([meta.minTsSec, meta.maxTsSec], [null, null], scenario);
    assert.deepEqual(spans, [], scenario);
  }
});

test('continuous tracing requires actual spans even when both marks match', () => {
  const w = createTraceWindow({ continuous: true });
  mark(w, w.marker, 1_000_000);
  mark(w, w.endMarker, 2_000_000);
  const { meta } = w.finish({ k: 1 });
  assert.equal(meta.boundsVerified, true);
  assert.equal(meta.targetMissing, false);
  assert.equal(meta.loss, true);
  assert.equal(meta.errorCode, 'TRACE_SPANS_MISSING');
  assert.equal(summarizeTraceCoverage([meta], []).unusableWindows, 1);
});

test('continuous tracing retains focused microsecond X and B/E events across the old 20s boundary', () => {
  const w = createTraceWindow({ continuous: true });
  const post = {
    kind: 'request', method: 'POST', route: '/workspace/:id/mobilecoder/permission/:id/reply',
    requestId: '1.7', permissionId: 'per_test', workspaceId: 'ws_test', timestamp: 20.9995,
  };
  const focusWindows = buildApprovalFocusWindows([
    post, { ...post, method: 'OPTIONS', requestId: 'pre', initiatorRequestId: post.requestId, timestamp: 21.0005 },
  ]);
  w.setFocusWindows(focusWindows);
  mark(w, w.marker, 1_000_000);
  const send = event => w.observe({ pid: 11, tid: 21, ...event });
  send({ ph: 'X', ts: 20_999_000, dur: 2_000, name: 'RunTask', cat: 'toplevel' });
  // Both touching endpoints are outside the half-open approval window.
  send({ ph: 'X', ts: 20_999_400, dur: 100, name: 'PrePaint' });
  send({ ph: 'X', ts: 20_999_450, dur: 100, name: 'Layout' });
  send({ ph: 'X', ts: 20_999_900, dur: 1, name: 'FunctionCall' });
  send({ ph: 'B', ts: 20_999_999, name: 'Mojo::Dispatch', cat: 'ipc' });
  send({ ph: 'E', ts: 21_000_001 });
  send({ ph: 'B', ts: 21_000_500, name: 'MajorGC' });
  send({ ph: 'E', ts: 21_000_900 });
  mark(w, w.endMarker, 41_000_000);
  const { meta, spans } = w.finish({ k: 1 });
  assert.deepEqual(spans.map(s => [s.name, s.durMs]), [
    ['RunTask', 2], ['Layout', 0.1], ['FunctionCall', 0.001], ['Mojo::Dispatch', 0.002],
  ]);
  const { windowCorrelations } = analyzeMainThreadTrace(spans, {
    preNormalized: true, targetPid: 11, targetTid: 21, traceWindows: [meta], focusWindows,
  });
  const [approval] = windowCorrelations;
  assert.equal(approval.coverageStatus, 'full');
  assert.equal(approval.accountedTotalMs, 1);
  assert.equal(approval.shortSpanExclusiveMs, 0.053);
  assert.deepEqual(approval.overlapByCategoryMs, { layout_style: 0.05, v8_js: 0.001, ipc: 0.002, toplevel: 0.947 });
  assert.deepEqual(summarizeTraceCoverage([meta], windowCorrelations), {
    approvals: { full: 1, partial: 0, missing: 0, unknown: 0 },
    gapCount: 0, totalGapMs: 0, unusableWindows: 0,
  });
});
