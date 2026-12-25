import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logRoot, recentLogs } from './worker-failure.mjs';
import { saveJson } from './storage.mjs';

const columns = ('ts pid parentPid bornMs creationFileTime user kernel cycles faults hardFaults ' +
  'reads writes readBytes writeBytes otherOps threads running ready waiting tid threadUser threadKernel ' +
  'switches state waitReason ioPending priority basePriority throttled systemIdle systemTotal').split(' ');

export function parseWorkerSample(line) {
  const parts=line.split(',');
  if (parts.length!==columns.length || parts.some(s=>!/^[-]?\d+$/.test(s))) return null;
  const point=Object.fromEntries(columns.map((key,i)=>[key,i===4?parts[i]:Number(parts[i])]));
  if (!Number.isSafeInteger(point.ts) || point.pid<=0 || point.ts<point.bornMs || point.ts-point.bornMs>45000) return null;
  return point;
}

// One process for the whole run. On EOF the native loop exits, even if Node was interrupted.
export async function startWorkerSampler(runtime,{platform=process.platform,intervalMs=50}={}) {
  if (platform!=='win32') return {status:'unsupported'};
  if (!Number.isSafeInteger(runtime?.pid) || runtime.pid<=0 || !/^\d{17,19}$/.test(runtime.creationId) ||
      !Number.isSafeInteger(intervalMs) || intervalMs<20 || intervalMs>1000) return {status:'unbound'};
  const source=fileURLToPath(new URL('./windows-worker-sampler.cs',import.meta.url)).replaceAll("'","''");
  const code="$ErrorActionPreference='Stop'; Add-Type -Path '"+source+"'; [WorkerProbe]::Run("+
    runtime.pid+',[long]'+runtime.creationId+','+intervalMs+')';
  const proc=spawn('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{
    windowsHide:true,stdio:['pipe','pipe','ignore'],
  });
  const samples=[],health={status:'starting',intervalMs,malformed:0,dropped:0};
  const stream=createInterface({input:proc.stdout});
  proc.stdin.on('error',()=>{});
  let ready,done,closing=false;
  const started=new Promise(resolve=>{ready=resolve;});
  const finished=new Promise(resolve=>{done=resolve;});
  const fail=reason=>{health.status=reason;ready();};
  stream.once('error',()=>fail('pipe-error'));
  proc.once('error',()=>fail('spawn-failed'));
  proc.stdout.once('error',()=>fail('pipe-error'));
  proc.once('close',code=>{
    if (!closing && ['starting','sampling'].includes(health.status)) fail('sampler-exited');
    if (closing && code!==0 && health.status==='sampling') fail('exit-error');
    done();
  });
  stream.on('line',line=>{
    if(line==='READY') {health.status='sampling';ready();return;}
    if(line==='ROOT_CHANGED') return fail('root-changed');
    const point=parseWorkerSample(line);
    if (!point) {health.malformed++;return;}
    if (samples.length>=150000) {health.dropped++;return;}
    samples.push(point);
  });
  const timer=setTimeout(()=>fail('startup-timeout'),10000);
  await started;
  clearTimeout(timer);
  if(health.status!=='sampling') proc.kill();
  return {health, samples, async stop(){
    closing=true;
    proc.stdin.end('stop\n');
    const timer=setTimeout(()=>proc.kill(),2500);
    try {await finished;} finally {clearTimeout(timer);}
  }};
}

const round=n=>Number.isFinite(n)?Math.round(n*100)/100:null;
const delta=(a,b,k)=>a[k]>=0 && b[k]>=a[k]?b[k]-a[k]:null;
const distribution=(data,key)=>Object.fromEntries([...new Set(data.map(x=>x[key]))].map(k=>[k,data.filter(x=>x[key]===k).length]));

// Snapshot deltas never charge a previous stage's work to a sub-interval shorter than the sampling period.
export function summarizeWorkerInterval(points,start,end) {
  const xs=points.filter(p=>p.ts>=start && p.ts<=end);
  const n=xs.length,wallMs=end-start;
  const quality={samples:n,wallMs,observedMs:n>1?xs.at(-1).ts-xs[0].ts:0};
  if (n<2 || !quality.observedMs) return {...quality,status:'insufficient_samples'};
  const a=xs[0],b=xs.at(-1),dt=quality.observedMs;
  const maxGapMs=Math.max(...xs.slice(1).map((p,i)=>p.ts-xs[i].ts));
  if(xs.some(v=>v.creationFileTime!==a.creationFileTime||v.pid!==a.pid)) return {...quality,status:'identity_changed'};
  const timing=(k)=>round((delta(a,b,k)??NaN)/10000);
  const userMs=timing('user'),kernelMs=timing('kernel');
  const cpuMs=userMs==null||kernelMs==null?null:round(userMs+kernelMs);
  const stable=xs.every(v=>v.tid===a.tid);
  const total=delta(a,b,'systemTotal'),idle=delta(a,b,'systemIdle');
  const states=stable?distribution(xs,'state'):{};
  const waits=stable?distribution(xs.filter(p=>p.state===5),'waitReason'):{};
  const io=stable?xs.filter(v=>v.ioPending>=0):[];
  const cycles=delta(a,b,'cycles');
  return {...quality,status:dt>=wallMs*.75 && maxGapMs<=Math.max(200,wallMs*.25) && stable && cpuMs!==null && delta(a,b,'reads')!==null?'sampled':'partial',
    from:a.ts,until:b.ts,maxGapMs,userMs,kernelMs,cpuMs,cpuPct:round(cpuMs===null?NaN:100*cpuMs/dt),
    systemBusyPct:total && idle!==null ? round(100*(total-idle)/total):null,
    cycles,cyclesPerCpuMs:cpuMs>0&&cycles!==null?round(cycles/cpuMs):null,
    faults:delta(a,b,'faults'),hardFaults:delta(a,b,'hardFaults'),
    readOps:delta(a,b,'reads'),writeOps:delta(a,b,'writes'),readBytes:delta(a,b,'readBytes'),writeBytes:delta(a,b,'writeBytes'),
    otherOps:delta(a,b,'otherOps'),explicitThrottling:distribution(xs,'throttled'),
    oldestThread:stable?{tid:a.tid,userMs:timing('threadUser'),kernelMs:timing('threadKernel'),switches:delta(a,b,'switches'),
      states,waitReasons:waits,priority:distribution(xs,'priority'),ioFlagSamples:io.length,
      ioPendingSamples:io.length?io.filter(v=>v.ioPending===1).length:null,
      waitingWithPendingIoSamples:io.length?io.filter(v=>v.ioPending===1 && v.state===5).length:null,
      readySamples:(states[1]??0)+(states[7]??0),runningSamples:states[2]??0,waitingSamples:states[5]??0}:null};
}

export async function readLines(file,signal,onLine) {
  const h=await open(file,'r');
  try {
    const st=await h.stat();
    if(!st.isFile() || st.nlink!==1 || !st.size) return;
    const reader=h.createReadStream({autoClose:false,end:st.size-1,signal});
    const lines=createInterface({input:reader,crlfDelay:Infinity});
    try {
      for await(const line of lines) {
        if(!line.includes('"timestamp"') || line.length>1024*1024)continue;
        let e;try{e=JSON.parse(line);}catch{continue;}
        if (onLine(e)===false) break;
      }
    } finally {lines.close();reader.destroy();}
  } finally {await h.close();}
}

export function correlateStarts(events,cases) {
  const result=[],pending=new Map();
  for(const e of [...events].sort((a,b)=>a.at-b.at)) {
    const bound=cases.get(e.sid);
    if (!bound || e.at<bound.from || e.at>bound.until)continue;
    if(e.message==='worker spawn') {pending.set(e.sid,e.at);continue;}
    const start=pending.get(e.sid);
    if(!start || !Number.isSafeInteger(e.pid)||e.pid<=0 || !['worker start completed','worker startup aborted, force killing'].includes(e.message)) continue;
    pending.delete(e.sid);
    result.push({caseId:bound.id,sessionId:e.sid,start,end:e.at,pid:e.pid,elapsedMs:e.at-start,
      outcome:e.message==='worker start completed'?'ready':'aborted',lastStage:e.lastStage});
  }
  return result;
}

export function matchWorker(points,item) {
  const found=points.filter(x=>x.pid===item.pid && x.bornMs>=item.start-5 && x.bornMs<=item.end && x.ts<=item.end);
  if (new Set(found.map(x=>x.creationFileTime)).size!==1) return [];
  return found.sort((a,b)=>a.ts-b.ts);
}

const allowed=new Map([
  ['lifecycle',['logging initialized']],['session.worker-entry',['worker started']],['project',['fromDirectory']],
  ['default',['creating instance','bootstrapping']],['plugin',['loading plugin','plugin.inventory']],
  ['session.worker-runner',['prewarming provider','provider prewarmed']],['file.write',['file write started','file write completed']],
]);

export function workerMarker(e) {
  if(!allowed.get(e.service)?.includes(e.message))return;
  const m={at:Date.parse(e.timestamp),message:e.message};
  if (e.message==='loading plugin') {
    const file=String(e.attributes?.path??'').replaceAll('\\','/').split(/[?#]/)[0];
    const name=path.posix.basename(file);
    m.plugin=file.includes('venusguard/dist/')?'venusguard/dist/index.js':/^[\w.-]{1,80}\.[cm]?js$/.test(name)?name:'other';
  }
  if(e.message==='file write completed' && Number.isFinite(e.attributes?.duration)) m.duration=e.attributes.duration;
  return m;
}

export function phaseDetail(item,markers,points) {
  const marks=markers.filter(m=>m.at>=item.start&&m.at<=item.end).sort((a,b)=>a.at-b.at);
  const at=name=>marks.find(m=>m.message===name)?.at;
  const plugins=marks.filter(m=>m.plugin),first=at('logging initialized'),inv=at('plugin.inventory');
  const stages=[
    [item.start,'入口至首日志'],[first,'实例引导'],[plugins[0]?.at,'插件初始化'],[inv,'会话准备'],
    [at('prewarming provider'),'模型配置预热'],[at('provider prewarmed'),'就绪回执'],
  ].filter(([start])=>Number.isFinite(start)).sort((a,b)=>a[0]-b[0]);
  const span=(name,start,end)=>({name,start,end,...summarizeWorkerInterval(points,start,end)});
  const segments=stages.map(([t,name],i)=>span(!first && i===0?'缺少首日志':name,t,stages[i+1]?.[0]??item.end));
  const loading=plugins.map((m,i)=>({...span(m.plugin,m.at,plugins[i+1]?.at??inv??item.end),closed:!!(plugins[i+1]||inv)}));
  return {...item,bornMs:points[0]?.bornMs??null,firstLogMs:first==null?null:first-item.start,
    process:summarizeWorkerInterval(points,item.start,item.end),segments,loading,marks};
}

// Only session IDs from submitted turns and their exact manager PIDs can enter the report.
export async function collectWorkerDetails({root,rows,samples,since,until,signal}) {
  const cases=new Map();
  for(const row of rows) for (const t of row.turns??[]) if(t.sessionId) {
    cases.set(t.sessionId,{id:row.case_id,from:Math.max(row.started_at??since,since),until});
  }
  const events=[];
  const backend=await recentLogs(path.join(root,'production/server/sdk'),'backend',since,signal);
  for(const {file} of backend) await readLines(file,signal,e=>{
    const sid=e.attributes?.sessionID;
    if(e.service!=='session.manager'||!cases.has(sid))return;
    const last=e.attributes.lastStartupStage;
    events.push({sid,at:Date.parse(e.timestamp),message:e.message,pid:e.attributes.pid,
      lastStage:typeof last==='string'&&/^[\w()-]{1,40}$/.test(last)?last:null});
  });
  const attempts=correlateStarts(events,cases),workers=[],selected=[];
  const sdk=await recentLogs(path.join(root,'development/cli/sdk'),'worker',since,signal).catch(()=>[]);
  for (const item of attempts) {
    const points=matchWorker(samples,item);
    const markers=[];
    for(const {file} of sdk.filter(v=>Number(path.basename(v.file).split('--')[2])===item.pid)) {
      await readLines(file,signal,e=>{
        const m=workerMarker(e);
        if(m && m.at>=item.start&&m.at<=item.end) markers.push(m);
      });
    }
    workers.push(phaseDetail(item,markers,points));
    selected.push(...points);
  }
  return {workers,selected};
}

export async function finishWorkerPerf({observer,product,accountId,runDir,rows,since,until}) {
  await observer.stop?.();
  if (!observer.health) return {status:observer.status};
  const root=logRoot(product,accountId);
  const health=observer.health;
  if(!root)return {...health,status:'missing-log-binding'};
  const {workers,selected}=await collectWorkerDetails({root,rows,samples:observer.samples,since,until,signal:AbortSignal.timeout(20000)});
  const attempts=workers.map(({caseId,pid,elapsedMs,outcome,firstLogMs,process,loading,segments,marks})=>({
    caseId,pid,elapsedMs,outcome,firstLogMs,process,plugins:loading.length,pluginMs:segments.find(x=>x.name==='插件初始化')?.wallMs??null,
    sdkWriteMs:marks.filter(m=>m.message==='file write completed'&&Number.isFinite(m.duration)).map(m=>m.duration),
  }));
  const status=health.status!=='sampling'?health.status:!attempts.length?'unmatched':
    health.dropped || health.malformed || workers.some(w=>w.process.status!=='sampled'||w.firstLogMs==null)?'partial':'sampled';
  const summary={...health,status,attempts};
  await writeFile(path.join(runDir,'worker-samples.ndjson'),selected.map(p=>JSON.stringify(p)+'\n').join(''));
  await saveJson(path.join(runDir,'worker-phases.json'),{health:summary,workers});
  return summary;
}

export function renderWorkerPerf(info) {
  if (!info)return [];
  const lines=['','## Windows · Coder worker 启动','','采集状态 '+info.status+'。进程 CPU 按单核 100% 计，读写包含文件、管道和设备。最早创建线程的就绪比例按采样点计算。',''];
  if (!info.attempts?.length) return [...lines,'当前没有可关联的 worker 启动记录。'];
  lines.push('|用例|PID|结果|启动 ms|首日志 ms|插件 ms|CPU %|就绪采样|切换次数|读 / 写 KiB|硬缺页|采样数|SDK 写入 ms|',
    '|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  const fmt=v=>v??'—',kb=v=>v==null?'—':(v/1024).toFixed(1);
  for (const a of info.attempts) {
    const p=a.process,t=p.oldestThread;
    lines.push('|'+[a.caseId,a.pid,a.outcome,a.elapsedMs,fmt(a.firstLogMs),fmt(a.pluginMs),fmt(p.cpuPct),
      t?t.readySamples+'/'+p.samples:'—',fmt(t?.switches),kb(p.readBytes)+' / '+kb(p.writeBytes),fmt(p.hardFaults),p.samples,
      a.sdkWriteMs?.join('、')||'—'].join('|')+'|');
  }
  return [...lines,'','阶段区间与日志见 `worker-phases.json`，PID 级样本见 `worker-samples.ndjson`。短区间缺测保留为空。'];
}

