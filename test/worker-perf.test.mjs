import test from 'node:test';
import assert from 'node:assert/strict';
import { correlateStarts, matchWorker, parseWorkerSample, phaseDetail, renderWorkerPerf, startWorkerSampler, summarizeWorkerInterval, workerMarker } from '../src/worker-perf.mjs';

const point=(ts=100)=>({...parseWorkerSample('100,77,5,90,134418641886688466,1000,500,10000,30,1,1,2,64,32,2,4,1,1,2,8,1000,500,10,2,-1,0,8,8,-1,20,40'),ts});

test('PID creation identity uses all 100 ns digits and refuses re-use',()=>{
  assert.equal(point().creationFileTime,'134418641886688466');
  assert.equal(parseWorkerSample('1,2,3'),null);
  const x={start:90,end:120,pid:77};
  const ok=point(),other={...point(110),creationFileTime:'134418641886688467'};
  assert.deepEqual(matchWorker([ok,{...other,bornMs:30},point(200)],x),[ok]);
  assert.deepEqual(matchWorker([ok,other],x),[]);
  assert.equal(summarizeWorkerInterval([ok,other],90,110).status,'identity_changed');
});

test('worker phase excludes samples outside endpoints and distinguishes waiting, CPU and I/O',()=>{
  const points=[point(90),{...point(100),state:1},{...point(150),state:5,waitReason:4,ioPending:1},
    {...point(200),user:701000,kernel:300500,reads:18,readBytes:2112,switches:14,hardFaults:3,systemIdle:50,systemTotal:100},point(300)];
  const p=summarizeWorkerInterval(points,100,200);
  assert.equal(p.samples,3);assert.equal(p.cpuPct,100);assert.equal(p.readOps,17);assert.equal(p.readBytes,2048);
  assert.equal(p.hardFaults,2);assert.equal(p.systemBusyPct,50);
  assert.deepEqual([p.oldestThread.switches,p.oldestThread.ioPendingSamples,p.oldestThread.readySamples,p.oldestThread.waitingSamples],[4,1,1,1]);
  assert.equal(p.oldestThread.waitingWithPendingIoSamples,1);
  const unknown=summarizeWorkerInterval(points.map(v=>({...v,ioPending:-1})),100,200).oldestThread;
  assert.equal(unknown.ioPendingSamples,null);
  assert.equal(unknown.waitingWithPendingIoSamples,null);
  assert.equal(summarizeWorkerInterval(points,110,160).status,'insufficient_samples');
  assert.equal(summarizeWorkerInterval([point(),{...point(150),reads:-1,tid:9}],100,150).readOps,null);
  assert.equal(summarizeWorkerInterval([point(),{...point(150),tid:9}],100,150).oldestThread,null);
});

test('manager timestamps gate adjacent attempts for a session and exclude unrelated spawns',()=>{
  const messages=['worker spawn','worker startup aborted, force killing','worker killed after startup timeout','worker spawn','worker start completed'];
  const events=messages.map((message,i)=>({message,sid:'s',at:100+i,pid:22+i})).reverse();
  const a=correlateStarts([...events,{sid:'other',message:'worker spawn',at:100}],new Map([['s',{id:'case',from:90,until:110}]]));
  assert.deepEqual(a.map(s=>[s.pid,s.start,s.outcome]),[[23,100,'aborted'],[26,103,'ready']]);
  const ns=phaseDetail(a[0],[],[]);
  assert.equal(ns.firstLogMs,null);assert.equal(ns.process.status,'insufficient_samples');
});

test('plugin gaps end at inventory or timeout, with no local paths or query strings',()=>{
  const m=workerMarker({timestamp:'1970-01-01T00:00:00.140Z',message:'loading plugin',service:'plugin',attributes:{path:'file:///profile/private/a.js?secret=1'}});
  assert.deepEqual(m,{at:140,message:'loading plugin',plugin:'a.js'});
  const detail=phaseDetail({start:90,end:300},[{at:110,message:'logging initialized'},m],[]);
  assert.equal(detail.loading[0].closed,false);assert.equal(detail.loading[0].wallMs,160);
  assert.equal(phaseDetail({start:90,end:300},[m,{at:150,message:'plugin.inventory'}],[]).loading[0].wallMs,10);
  assert.deepEqual(renderWorkerPerf(),[]);
  assert.ok(!renderWorkerPerf({status:'partial',attempts:[{...detail,plugins:1}]}).join(' ').includes('NaN'));
});

test('worker collection stays opt-in and does not launch on an unbound or non-Windows host',async()=>{
  assert.equal((await startWorkerSampler(null,{platform:'linux'})).status,'unsupported');
  assert.equal((await startWorkerSampler({pid:1,creationId:'x'},{platform:'win32'})).status,'unbound');
});

test('real log reader and report select only this run, account, pid and interval',async t=>{
  const {mkdtemp,mkdir,writeFile,readFile,rm}=await import('node:fs/promises');
  const path=await import('node:path');
  const {tmpdir}=await import('node:os');
  const {finishWorkerPerf}=await import('../src/worker-perf.mjs');
  const base=await mkdtemp(path.join(tmpdir(),'mw-worker-test-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const home=path.join(base,'mobilework-dev-data','home','project');
  const product={desktopRuntime:{pid:123,userDataDir:base},traceFiles:[path.join(home,'telemetry','engine-trace-registry.ndjson')]};
  const root=path.join(home,'users','acct','engine-logs');
  const write=async (sub,file,rows)=>{
    const dest=path.join(root,sub);
    await mkdir(dest,{recursive:true});
    await writeFile(path.join(dest,file),rows.map(([ms,service,message,attributes])=>
      JSON.stringify({timestamp:new Date(ms).toISOString(),service,message,attributes})).join('\n'));
  };
  await write('production/server/sdk','backend--a.ndjson',[
    [90,'session.manager','worker spawn',{sessionID:'mine'}],
    [110,'session.manager','worker spawn',{sessionID:'other'}],
    [190,'session.manager','worker start completed',{sessionID:'other',pid:80}],
    [200,'session.manager','worker start completed',{sessionID:'mine',pid:77}],
  ]);
  await write('development/cli/sdk','worker--a--77--sdk.ndjson',[
    [110,'lifecycle','logging initialized',{}],
    [150,'plugin','loading plugin',{path:'file:///private/demo.js?token=secret'}],
    [180,'plugin','plugin.inventory',{}],
    [201,'plugin','loading plugin',{path:'file:///private/other.js'}],
  ]);
  let stopped=false;
  const data=await finishWorkerPerf({observer:{stop:()=>{stopped=true;},health:{status:'sampling'},
    samples:[point(),point(150),point(200),{...point(),pid:80}]},product,accountId:'acct',runDir:base,
    rows:[{case_id:'A',started_at:80,turns:[{sessionId:'mine'}]}],since:80,until:300});
  assert.equal(stopped,true);
  assert.equal(data.attempts.length,1);
  assert.equal(data.attempts[0].process.samples,3);
  assert.equal(data.attempts[0].firstLogMs,20);
  assert.equal(data.attempts[0].pluginMs,30);
  assert.equal(data.status,'sampled');
  const text=await readFile(path.join(base,'worker-phases.json'),'utf8');
  assert.doesNotMatch(text,/secret|private\/|other\.js|acct/);
  assert.match(text,/demo\.js/);
  assert.match(renderWorkerPerf(data).join('\n'),/\|A\|77\|ready\|110\|20\|30\|/);
});
