import { readFile, writeFile, stat, realpath, rename } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const execute=promisify(execFile);
const lib=fileURLToPath(new URL('./worker-etw/',import.meta.url));
const count=(xs,key)=>{const m=new Map();for(const x of xs){const k=key(x);m.set(k,(m.get(k)??0)+1);}return Object.fromEntries([...m].sort((a,b)=>b[1]-a[1]));};
const sorted=(m,n=10)=>Object.entries(m).sort((a,b)=>b[1]-a[1]).slice(0,n);
const head=(m,n)=>Object.fromEntries(sorted(m,n));
const add=(obj,k,v)=>{obj[k]=(obj[k]??0)+v;};
const ms=obj=>Object.fromEntries(Object.entries(obj).map(([k,v])=>[k,v/1000]));

// Reconstruct disjoint intervals, never treating a ReadyThread notification during execution as switch-out.
export function scheduling(events,tid,start,end,topology={}) {
  const byCpu={},byClass={},byNext={},slices=[],stateUs={running:0,ready:0,waiting:0,standby:0,unknown:0};
  let state='unknown',last=start,cpu,unpaired=0,switches=0,readyEvents=0;
  const close=t=>{
    const dt=Math.max(0,t-last);
    if(dt) {
      stateUs[state]+=dt;
      if(state==='running'){add(byCpu,cpu,dt);add(byClass,topology[cpu]??'unknown',dt);}
      slices.push({start:last,end:t,state});
    }
    last=t;
  };
  for(const e of events){
    if(e.tid!==tid||e.t>=end)continue;
    if(e.t<start){
      if(e.k==='in'){state='running';cpu=e.cpu;}
      if(e.k==='out')state=({1:'ready',3:'standby',5:'waiting'})[e.state]??'unknown';
      if(e.k==='ready'&&(state==='waiting'||state==='unknown'))state='ready';
      continue;
    }
    if(e.k==='in'){
      if(state==='running')unpaired++;
      close(e.t);cpu=e.cpu;state='running';
    }else if(e.k==='out'){
      if(state!=='running'||cpu!==e.cpu)unpaired++;
      close(e.t);switches++;add(byNext,e.next,1);
      state=({1:'ready',3:'standby',5:'waiting'})[e.state]??'unknown';
    }else if(e.k==='ready' && (state==='waiting'||state==='unknown')){
      close(e.t);readyEvents++;state='ready';
    }
  }
  close(end);
  return {statesMs:ms(stateUs),cpuMs:ms(byCpu),classMs:ms(byClass),switches,readyEvents,unpaired,
    next:head(byNext,14),slices};
}

export function summarizeIo(events,tid,from,to,slices=[]){
  const io=events.filter(e=>e.k==='io'&&e.t<to&&e.end>=from&&e.end>=e.t);
  const byFile=new Map(),byOp={},main=io.filter(e=>e.tid===tid).sort((a,b)=>a.t-b.t);
  for(const e of io){
    const key=e.op+'|'+e.file;
    if(!byFile.has(key))byFile.set(key,{file:e.file,op:e.op,n:0,mainN:0,us:0,maxUs:0,nonzeroStatus:0,requestedBytes:0});
    const item=byFile.get(key);
    const dur=Math.min(e.end,to)-Math.max(e.t,from);
    item.n++;item.us+=dur;item.maxUs=Math.max(item.maxUs,dur);item.requestedBytes+=e.size;
    if(e.status!==0)item.nonzeroStatus++;
    if(e.tid===tid){item.mainN++;add(byOp,e.op,dur);}
  }
  const spans=[];
  for(const e of main) {
    const t=Math.max(e.t,from),end=Math.min(e.end,to);
    if(!spans.length||spans.at(-1).end<t)spans.push({t,end});else spans.at(-1).end=Math.max(end,spans.at(-1).end);
  }
  const overlap={};let i=0;
  for (const b of spans) {
    while(i<slices.length && slices[i].end<=b.t)i++;
    for(let j=i;j<slices.length && slices[j].start<b.end;j++){
      const s=slices[j];
      add(overlap,s.state,Math.max(0,Math.min(b.end,s.end)-Math.max(b.t,s.start)));
    }
  }
  const files=[...byFile.values()].sort((a,b)=>b.us-a.us);
  return {operations:io.length,mainOperations:main.length,mainByOpMs:ms(byOp),
    mainUnionMs:spans.reduce((s,b)=>s+b.end-b.t,0)/1000,mainOverlapMs:ms(overlap),
    maxMs:io.reduce((s,e)=>Math.max(s,Math.min(e.end,to)-Math.max(e.t,from)),0)/1000,
    unnamed:io.filter(e=>e.file==='?').length,files};
}

function mapAddresses(events){
  const images=events.filter(e=>e.k==='image'&&e.size>0).map(e=>({...e,base:BigInt('0x'+e.addr)}))
    .sort((a,b)=>a.base<b.base?-1:a.base>b.base?1:0);
  const memo=new Map();
  return s=>{
    if(memo.has(s))return memo.get(s);
    const x=BigInt('0x'+s);
    let lo=0,hi=images.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(images[mid].base<=x)lo=mid+1;else hi=mid;}
    const m=images[lo-1],rva=m?x-m.base:null;
    const result=m&&rva<BigInt(m.size)?m.file+'+0x'+rva.toString(16):'unknown';
    memo.set(s,result);return result;
  };
}
function profile(samples,address){
  const stacks=samples.filter(x=>x.frames.length);
  return {samples:samples.length,withStack:stacks.length,
    modules:head(count(samples,s=>address(s.ip).split('+0x')[0]),12),
    hot:head(count(samples,s=>address(s.ip)),20),
    chains:head(count(stacks,s=>s.frames.slice(0,5).map(address).join(' ← ')),18)};
}
function coreLoad(events,from,to,topology){
  const byClass={};
  for(const e of events)if(e.k==='load'&&e.ms*1000>=from&&(e.ms+100)*1000<=to){
    const c=topology[e.cpu]??'unknown';
    byClass[c]??={};
    add(byClass[c],e.owner,e.duration);
  }
  return Object.fromEntries(Object.entries(byClass).map(([k,m])=>[k,head(ms(m),18)]));
}

export function analyzeWorker(events,worker,topology={}) {
  const stat=events.find(e=>e.k==='stats');
  const births=events.filter(e=>e.k==='birth'&&e.t>=worker.start*1000&&e.t<=worker.end*1000);
  if(!stat||stat.pid!==worker.pid||births.length!==1||!/^(bun|mobile-?coder|opencode)\.exe$/i.test(births[0].image)||
      (worker.bornMs!=null&&Math.abs(births[0].t/1000-worker.bornMs)>3))return {status:'identity-unconfirmed',pid:worker.pid};
  const time=events.filter(e=>e.t!=null&&e.t>=births[0].t).sort((a,b)=>a.t-b.t);
  const thread=time.find(e=>e.k==='thread');
  const tid=thread?.tid;
  if(!tid||worker.process?.oldestThread?.tid!=null && worker.process.oldestThread.tid!==tid)return {status:'thread-unconfirmed',pid:worker.pid};
  const address=mapAddresses(events),files=[];
  const sections=[];
  for(const section of worker.segments) {
    const from=section.start*1000,to=section.end*1000;
    const coverage=stat.min<=from&&stat.max>=to&&stat.lost===0?'full':stat.max<from||stat.min>to?'missing':'partial';
    const info={name:section.name,from:section.start,to:section.end,coverage};
    sections.push(info);
    if(coverage==='missing'||to<=from)continue;
    // Carry the scheduler state across stage boundaries.
    const a=scheduling(time,tid,from,to,topology);
    const {slices,...schedule}=a;
    const samples=time.filter(e=>e.k==='cpu'&&e.t>=from&&e.t<to);
    const {files:rows,...io}=summarizeIo(time,tid,from,to,slices);
    files.push(...rows.map(row=>({phase:section.name,...row})));
    Object.assign(info,{schedule,main:profile(samples.filter(s=>s.tid===tid),address),process:profile(samples,address),io,
      loadCpuMs:coreLoad(events,from,to,topology),topFiles:rows.slice(0,6)});
  }
  const status=worker.firstLogMs!=null && sections.every(s=>s.coverage==='full' && s.schedule?.unpaired===0) &&
    sections[0]?.main?.withStack && stat.ends && stat.starts===stat.ends &&
    sections[0]?.schedule?.switches && !stat.conflict && !stat.unresolvedStackKeys?'captured':'partial';
  return {status,caseId:worker.caseId,pid:worker.pid,tid,birth:births[0],threadAt:thread.t,stat,sections,files};
}
// A CPU number is unique only inside a processor group. Leave multi-group traces unclassified.
export function topologyMap(csv) {
  const lines=csv.trim().split(/\r?\n/).map(l=>l.split(',').map(Number));
  if(!lines.length||lines.some(l=>l.length!==5 || l.some(x=>!Number.isInteger(x)||x<0) || l[0]!==0)||
      new Set(lines.map(l=>l[1])).size!==lines.length) return {};
  return Object.fromEntries(lines.map(([,cpu,,cls])=>[cpu,'class'+cls]));
}

export async function recordCpuTopology(runDir) {
  const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const {stdout}=await execute(exe,['-NoProfile','-NonInteractive','-File',path.join(lib,'topology.ps1')],{windowsHide:true,timeout:10000});
  const map=topologyMap(stdout);
  if(!Object.keys(map).length)return {};
  await writeFile(path.join(runDir,'worker-topology.json'),JSON.stringify({map,cpuSets:stdout.trim().split(/\r?\n/)}));
  return map;
}

export function kernelLines(summary) {
  if(!summary)return [];
  const lines=['','## Windows 内核跟踪',''];
  if(!summary.workers?.length)return [...lines,'采集状态 '+summary.status+'。未输出可用于归因的启动数据。'];
  lines.push('表中耗时单位为 ms。入口线程按首个线程创建事件与采样 TID 核对。文件区间取并集，可与运行或就绪重叠。','',
    '|用例|PID|覆盖|首日志|运行|就绪|等待|切出|文件区间|有栈 / CPU 样本|丢失事件|',
    '|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for(const w of summary.workers) {
    const s=w.sections?.[0],m=s?.schedule?.statesMs;
    const value=x=>x??'—';
    lines.push('|'+[w.caseId,w.pid,w.status,value(w.firstLogMs),value(m?.running),value(m?.ready),value(m?.waiting),
      value(s?.schedule?.switches),value(s?.io?.mainUnionMs),s?.main?.samples!=null?s.main.withStack+' / '+s.main.samples:'—',value(w.stat?.lost)].join('|')+'|');
  }
  return [...lines,'','详见 worker-kernel.json、worker-*-events.ndjson 和 worker-*-files.ndjson。缺帧或覆盖不全时标注 partial。ETL 是本机全系统原始跟踪，请勿直接外发。'];
}

export async function decodeKernel(runDir,kernel,{useLocalTopology=false}={}) {
  const readJSON=async name=>JSON.parse(await readFile(path.join(runDir,name),'utf8'));
  kernel??=(await readJSON('run.json')).workerKernel;
  if(!kernel?.capture?.length) return {status:kernel?.status??'not-recorded',workers:[]};
  const workers=(await readJSON('worker-phases.json')).workers;
  let topology=(await readJSON('worker-topology.json').catch(()=>({}))).map??{};
  if(!Object.keys(topology).length&&useLocalTopology)topology=await recordCpuTopology(runDir);
  const opts={windowsHide:true,timeout:120000,maxBuffer:4194304,env:{...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}};
  const build=['build',path.join(lib,'WorkerEtw.csproj'),'-c','Release','--nologo','-v:q','-p:RestoreSources='+lib.replace(/[\\/]$/,'')];
  if(process.env.MW_EVAL_TRACEEVENT_DIR)build.push('-p:TraceLibDir='+path.resolve(process.env.MW_EVAL_TRACEEVENT_DIR));
  if(workers.length)await execute('dotnet',build,opts);
  const results=[];
  for(const worker of workers) {
    const {caseId,pid,start,end,firstLogMs}=worker;
    const candidates=kernel.capture.filter(c=>c.caseId===caseId && /^private-kernel\/worker-\d+\.etl$/.test(c.file??''));
    const base={caseId,pid,start,firstLogMs};
    if(candidates.length!==1 || ![pid,start,end].every(Number.isSafeInteger)||pid<=0||end<=start) {
      results.push({...base,status:'unmatched'});continue;
    }
    const file=path.resolve(runDir,candidates[0].file);
    const name='worker-'+pid+'-'+start;
    const out=path.join(runDir,name+'-events.ndjson');
    try {
      const absolute=await realpath(file);
      if(path.relative(await realpath(runDir),absolute).startsWith('..')||!(await stat(absolute)).isFile())throw Error('invalid path');
      await execute('dotnet',[path.join(lib,'bin/Release/net6.0/WorkerEtw.dll'),absolute,String(pid),String(start),String(end),out+'.tmp'],opts);
      const data=(await readFile(out+'.tmp','utf8')).trim().split(/\r?\n/).map(l=>JSON.parse(l));
      const {files=[],...analysis}=analyzeWorker(data,worker,topology);
      await rename(out+'.tmp',out);
      const perFile=name+'-files.ndjson';
      await writeFile(path.join(runDir,perFile),files.map(f=>JSON.stringify(f)+'\n').join(''));
      results.push({...base,...analysis,perFile,events:path.basename(out)});
    }catch(e){results.push({...base,status:'decode-error',errorCode:e.code??'invalid-data'});}
  }
  const summary={status:results.length&&results.every(w=>w.status==='captured')?'captured':'partial',topology,workers:results};
  await writeFile(path.join(runDir,'worker-kernel.json'),JSON.stringify(summary,null,2)+'\n');
  await writeFile(path.join(runDir,'worker-kernel.md'),kernelLines(summary).join('\n')+'\n');
  return summary;
}
