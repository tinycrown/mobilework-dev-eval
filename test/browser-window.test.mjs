import test from 'node:test';
import assert from 'node:assert/strict';
import { createTraceWindow } from '../src/trace-window.mjs';

function capture({ continuous = true, loss = false, noFocus = false } = {}) {
  const w = createTraceWindow({ continuous });
  if (!noFocus) w.setFocusWindows([
    { id: 'test', startSec: 1.05, endSec: 1.15 },
    { id: 'quiet', startSec: 1.6, endSec: 1.7 },
    { id: 'outside', startSec: 0.5, endSec: 1.1 },
  ]);
  const emit = (pid,tid,event) => w.observe({pid,tid,...event});
  const thread = (pid,tid,name) => emit(pid,tid,{ph:'M',ts:0,name:'thread_name',args:{name}});
  thread(2,10,'CrRendererMain');
  thread(3,10,'CrBrowserMain');
  thread(3,11,'Chrome_IOThread');
  thread(4,11,'Chrome_IOThread');
  thread(5,11,'Other');
  emit(2,10,{ph:'R',ts:1_000_000,name:w.marker,cat:'blink.user_timing'});
  emit(2,10,{ph:'X',ts:1_050_000,dur:5_000,name:'Layout'});
  emit(3,10,{ph:'B',ts:1_020_000,name:'ThreadControllerImpl::RunTask',cat:'toplevel'});
  emit(3,10,{ph:'X',ts:1_070_000,dur:30_000,name:'FunctionCall',cat:'v8.execute',
    args:{data:{url:'https://example.invalid/secret'}}});
  emit(3,10,{ph:'E',ts:1_170_000});
  emit(3,11,{ph:'X',ts:1_050_000,dur:100,name:'Mojo::Dispatch',cat:'ipc'});
  emit(4,11,{ph:'X',ts:1_060_000,dur:250,name:'MajorGC',cat:'v8.gc'});
  emit(5,11,{ph:'X',ts:1_060_000,dur:10_000,name:'Other'});
  emit(2,10,{ph:'R',ts:2_000_000,name:w.endMarker,cat:'blink.user_timing'});
  return w.finish({k:1,loss});
}

test('continuous browser and IO windows stay separate from renderer and other PIDs', () => {
  const { browserThreads, spans } = capture();
  assert.deepEqual(spans.map(s => s.name), ['Layout']);
  assert.deepEqual(browserThreads.map(t => [t.pid,t.tid,t.threadName]), [
    [3,10,'CrBrowserMain'], [3,11,'Chrome_IOThread'], [4,11,'Chrome_IOThread'],
  ]);
  const [main,io,other] = browserThreads.map(t => t.windowCorrelations[0]);
  assert.equal(main.id,'test');
  assert.equal(main.coverageStatus,'full');
  assert.equal(main.longestTopLevelOverlapMs,100);
  assert.equal(main.longestTopLevelTaskMs,150);
  assert.deepEqual(main.overlapByCategoryMs,{toplevel:70,v8_js:30});
  assert.deepEqual(io.overlapByCategoryMs,{ipc:0.1});
  assert.deepEqual(other.overlapByCategoryMs,{gc:0.25});
  assert.doesNotMatch(JSON.stringify(browserThreads),/secret|https:|args|startSec|raw/);
});

test('quiet, out-of-bounds and lossy runs never infer browser idleness', () => {
  for (const t of capture().browserThreads) {
    const [,quiet,outside] = t.windowCorrelations;
    assert.equal(quiet.coverageStatus,'unknown');
    assert.equal(outside.coverageStatus,'missing');
    for (const w of [quiet,outside]) {
      assert.equal(w.observedBusyMs,null);
      assert.equal(w.idleMs,null);
    }
  }
  for (const t of capture({loss:true}).browserThreads) {
    for (const w of t.windowCorrelations) {
      assert.equal(w.coverageStatus,'missing');
      assert.equal(w.accountedTotalMs,null);
      assert.deepEqual(w.topExclusiveEvents,[]);
    }
  }
  assert.deepEqual(capture({noFocus:true}).browserThreads,[]);
  assert.equal(capture({continuous:false}).browserThreads,undefined);
});
