import test from 'node:test';
import assert from 'node:assert/strict';
import { continuousTraceConfig, continuousTraceSession, rendererProfiler, connectMainProfiler } from '../src/continuous-trace.mjs';
import { createTraceWindow } from '../src/trace-window.mjs';

test('one actual tracing session spans 8 logical intervals, early or dropped data cannot pass', async () => {
  const config = continuousTraceConfig({includeMainThread:true});
  assert.equal(config.traceConfig.recordMode,'recordUntilFull');
  assert.equal(config.traceConfig.traceBufferSizeInKb,512*1024);
  for (const cat of ['netlog','devtools.timeline','blink.user_timing']) assert.ok(config.traceConfig.includedCategories.includes(cat));
  assert.throws(()=>continuousTraceConfig({bufferMb:2048}));
  const names=[],batches=[],samples=[];
  const session=continuousTraceSession(config, batch=>batches.push(...batch), s=>samples.push(s.fill));
  const client={async send(method){
    names.push(method);
    if (method==='Tracing.end') {
      session.observe('Tracing.dataCollected',{value:[1,2]});
      session.observe('Tracing.dataCollected',{value:[3]});
      session.observe('Tracing.tracingComplete',{dataLossOccurred:false});
    }
  }};
  await session.start(client);
  await assert.rejects(()=>session.start(client));
  for (let i=1;i<=8;i++) session.observe('Tracing.bufferUsage',{value:i/10});
  assert.deepEqual(names,['Tracing.start']);
  const result=await session.stop(client,100);
  await assert.rejects(()=>session.stop(client,100));
  assert.deepEqual(names,['Tracing.start','Tracing.end']);
  assert.deepEqual(batches,[1,2,3]);
  assert.equal(samples.length,8);
  assert.equal(result.peakFill,0.8);
  assert.equal(result.events,3);
  assert.equal(result.loss,false);
});

test('full buffer, premature completion, reported loss, no data and watchdog timeout degrade the capture',async()=>{
  for (const fault of ['full','early','dropped','empty','timeout']) {
    const s=continuousTraceSession(continuousTraceConfig({includeMainThread:false}),()=>{});
    const done=()=>s.observe('Tracing.tracingComplete',{dataLossOccurred:fault==='dropped'});
    const client={async send(method){if (method==='Tracing.end' && fault!=='timeout') done();}};
    await s.start(client);
    if(fault!=='empty') s.observe('Tracing.dataCollected',{value:[{}]});
    if(fault==='full') s.observe('Tracing.bufferUsage',{percentFull:1});
    if(fault==='early') done();
    const result=await s.stop(client,25);
    assert.equal(result.loss,true,fault);
    assert.equal(result.earlyStop,fault==='early');
    assert.equal(!!result.timedOut,fault==='timeout');
  }
});

test('real marker calls emit two distinct QA marks and discard their performance entries',async()=>{
  const w=createTraceWindow({continuous:true});
  const page={async send(method,{expression}){
    assert.equal(method,'Runtime.evaluate');
    const [,marker]=expression.match(/performance\.mark\("([\w-]+)"\)/);
    assert.ok(expression.includes('performance.clearMarks("'+marker+'")'));
    w.observe({pid:3,tid:7,ts:marker===w.marker?1000:9000,name:marker,cat:'blink.user_timing',ph:'I'});
    return {result:{value:true}};
  }};
  await w.identify(page);
  w.observe({pid:3,tid:7,ts:1500,dur:5000,ph:'X',name:'RunTask',cat:'toplevel'});
  await w.identify(page,undefined,true);
  const {meta}=w.finish({k:1});
  assert.deepEqual(meta.markers,['seen','seen']);
  assert.equal(meta.boundsVerified,true);
  assert.equal(meta.loss,false);
});

test('optional CPU profile uses monotonic brackets, closure survives a profiler refusal',async()=>{
  let i=0;
  const calls=[];
  const page={async send(method){
    calls.push(method);
    if(method==='Performance.getMetrics') return {metrics:[{name:'Timestamp',value:[2,2.2,3,3.1][i++]}]};
    if(method==='Profiler.stop') return {profile:{startTime:2100000,endTime:3010000,nodes:[],samples:[],timeDeltas:[]}};
  }};
  const p=rendererProfiler(page);
  assert.equal(await p.start(),true);
  assert.equal((await p.stop([])).clockAligned,true);
  assert.equal(calls.at(-1),'Profiler.disable');
  const rejected=rendererProfiler({async send(){throw Error('rejected');}});
  assert.equal(await rejected.start(),false);
  assert.deepEqual(await rejected.stop([]),{status:'start-failed'});
});

test('Electron main profiler rejects unrelated instances and uses the renderer monotonic timebase',async()=>{
  for (const data of [{pid:12,port:3030},{pid:21,port:-1},{pid:21,port:65536}])
    await assert.rejects(connectMainProfiler(data,21),/Invalid QA profiler binding/);
  const calls=[];
  const clock=[40,41,45,46];
  const page={async send(method){
    calls.push('page:'+method);
    if(method==='Performance.getMetrics') return {metrics:[{name:'Timestamp',value:clock.shift()}]};
  }};
  const main={async send(method){
    calls.push('main:'+method);
    if(method==='Profiler.stop') return {profile:{startTime:40500000,endTime:45200000,nodes:[],samples:[],timeDeltas:[]}};
  }};
  const p=rendererProfiler(page,main);
  assert.equal(await p.start(),true);
  assert.equal((await p.stop([])).clockAligned,true);
  assert.equal(clock.length,0);
  assert.ok(calls.includes('main:Profiler.start') && calls.includes('main:Profiler.stop'));
  assert.ok(!calls.some(x=>x.startsWith('main:Performance.')||x.startsWith('page:Profiler.')));
});
