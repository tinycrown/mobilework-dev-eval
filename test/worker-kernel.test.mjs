import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {analyzeWorker,scheduling,summarizeIo,topologyMap,kernelLines} from '../src/worker-kernel-analysis.mjs';
import {collectKernelFiles} from '../src/worker-kernel.mjs';
import {loadConfig} from '../src/config.mjs';
const timeline=[
  {t:5,k:'in',cpu:16,tid:3},{t:10,k:'ready',tid:3},
  {t:25,k:'out',tid:3,cpu:16,state:5,next:'idle'},
  {t:35,k:'ready',tid:3},{t:55,k:'in',tid:3,cpu:2},
  {t:65,k:'out',tid:3,state:1,cpu:2,next:'manager'},{t:85,k:'in',cpu:2,tid:3},
  {t:90,k:'out',tid:9,cpu:2,next:'idle'}
];
test('kernel | Run, ReadyThread, CSwitch, migration and wake before sleep are disjoint',()=>{
  const s=scheduling(timeline,3,0,100,{16:'E',2:'P'});
  assert.deepEqual(s.statesMs,{unknown:.005,running:.045,ready:.04,waiting:.01,standby:0});
  assert.deepEqual(s.classMs,{E:.02,P:.025});
  assert.equal(s.unpaired,0);
  assert.deepEqual(scheduling(timeline,3,19,25).statesMs.running,.006);
  assert.equal(scheduling(timeline,3,70,89).statesMs.ready,.015);
  assert.equal(scheduling(timeline.slice(2),3,0,100).unpaired,1);
});
test('kernel | file operations are clipped and deduplicated for wall time, waits are intersections',()=>{
  const io=(t,end,tid=3)=>({k:'io',t,end,tid,op:'read',file:'a',size:40,status:0});
  const s=scheduling(timeline,3,20,50);
  const r=summarizeIo([io(18,30),io(27,60),io(33,36,2),io(90,120)],3,20,50,s.slices);
  assert.equal(r.mainUnionMs,.03);
  assert.equal(r.files[0].n,3);
  assert.equal(r.files[0].us,36);
  assert.equal(r.mainOverlapMs.waiting,.01);
  assert.equal(r.mainOverlapMs.ready,.015);
  assert.equal(r.mainOverlapMs.running,.005);
});
test('kernel | topology leaves ambiguous processor groups unassigned',()=>{
  assert.deepEqual(topologyMap('0,0,0,1,2\n0,8,8,0,0'),{0:'class1',8:'class0'});
  assert.deepEqual(topologyMap('0,0,0,1,2\n1,0,0,1,2'),{});
  assert.deepEqual(topologyMap(''),{});
});
const worker={caseId:'OPS-C04',pid:10,bornMs:100,start:100,end:102,firstLogMs:2,segments:[{name:'entry',start:100,end:102}]};
const etw=[
  {k:'stats',pid:10,min:90000,max:103000,lost:0,starts:1,ends:1},
  {k:'birth',t:100001,image:'bun.exe'},{k:'thread',t:100002,tid:3},
  {k:'image',addr:'ffff900000000000',file:'kernel.sys',size:300},
  {k:'cpu',t:100030,tid:3,ip:'ffff90000000000c',frames:['ffff90000000000c']},
  ...timeline.map(x=>({...x,t:x.t+100000}))
];
test('kernel | preserves kernel address precision and refuses PID reuse or mismatched TID',()=>{
  const s=analyzeWorker(etw,worker);
  assert.equal(s.status,'captured');
  assert.equal(s.sections[0].main.hot['kernel.sys+0xc'],1);
  assert.equal(analyzeWorker([...etw,etw[1]],worker).status,'identity-unconfirmed');
  assert.equal(analyzeWorker(etw,{...worker,process:{oldestThread:{tid:12}}}).status,'thread-unconfirmed');
  assert.equal(analyzeWorker(etw,{...worker,firstLogMs:null}).status,'partial');
});
test('kernel | event losses, clipped windows, unresolved I/O and missing samples do not pass',()=>{
  for(const bad of [{lost:3},{min:100010},{ends:0},{conflict:2},{unresolvedStackKeys:1}]){
    assert.equal(analyzeWorker([{...etw[0],...bad},...etw.slice(1)],worker).status,'partial');
  }
  const no=analyzeWorker([{...etw[0],max:99999},...etw.slice(1)],worker);
  assert.equal(no.sections[0].coverage,'missing');
  assert.equal(no.sections[0].schedule,undefined);
  assert.doesNotMatch(kernelLines({workers:[no]}).join(' '),/undefined|NaN/);
});
test('kernel | configuration is explicit and includes worker samples',async()=>{
  assert.equal((await loadConfig(undefined,{workerKernel:true})).workerPerf,true);
  await assert.rejects(loadConfig(undefined,{workerKernel:'true'}),/workerKernel/);
});
test('kernel | recorder transfers only the requested unique file and refuses overwrite',async t=>{
  const base=await mkdtemp(path.join(tmpdir(),'mw-kernel-test-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const src=path.join(base,'worker-1.etl');
  const saved=()=>({folder:base,capture:[{index:1,status:'saved'}]});
  await writeFile(src,'a');
  const item=await collectKernelFiles(saved(),base);
  assert.equal(item.status,'recorded');
  await writeFile(src,'b');
  assert.equal((await collectKernelFiles(saved(),base)).status,'partial');
  assert.equal(await readFile(path.join(base,item.capture[0].file),'utf8'),'a');
  assert.equal(await readFile(src,'utf8'),'b');
});

