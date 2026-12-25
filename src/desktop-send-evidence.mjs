import {execFileSync} from 'node:child_process';
import {open,readFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import {recentLogs} from './worker-failure.mjs';
import {engineRoot} from './desktop-send-capture.mjs';
import {networkRequestPhases} from './network-analysis.mjs';
import {calibratedPhases} from './send-stage-probe.mjs';
import {summarizeFirstSend} from './first-send-metrics.mjs';

const finite=Number.isFinite;
const unique=a=>a.length===1?a[0]:null;

// Read a bounded tail only. No raw log strings, user names, paths or prompts
// are included in the performance report.
async function tail(file,bytes){
  if(path.relative(file,await realpath(file)))throw Error('alias');
  const h=await open(file,'r');
  try{
    const info=await h.stat();
    if(!info.isFile()||info.nlink!==1)throw Error('not a regular log');
    const offset=Math.max(info.size-bytes,0),buf=Buffer.alloc(info.size-offset);
    const {bytesRead}=await h.read(buf,0,buf.length,offset);
    const lines=buf.toString('utf8',0,bytesRead).split(/\r?\n/);
    if(offset)lines.shift();
    lines.pop();
    return lines;
  }finally{await h.close()}
}

export function parseStartup(lines,createdMs){
  if(!finite(createdMs))return {status:'identity-unavailable'};
  const starts=lines.map((s,i)=>({i,m:s.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) \[INFO\] \[main\] .+ starting: version=/)})).filter(x=>x.m);
  const match=unique(starts.filter(x=>{
    const delay=Date.parse(x.m[1].replace(' ','T'))-createdMs;
    return delay>=-1000 && delay<=60000;
  }));
  if(!match||match!==starts.at(-1))return {status:'unmatched-start'};
  const components=lines.slice(match.i+1).filter(s=>s.includes('[main] [components]'));
  const final=unique(components.map(s=>s.match(/\[components\] ready 耗时 ([\d.]+)s.*resources=(\{.*\}) sidecars=(\{.*\})/)).filter(Boolean));
  if(!final||!finite(Number(final[1])))return {status:'no-ready-record'};
  const known=new Set(['python','node','presets','mobilecoder-plugin-seed']);
  const groups=[JSON.parse(final[2]),JSON.parse(final[3])];
  const names=key=>groups.flatMap(g=>g[key]??[]).filter(x=>known.has(x));
  const extracted=names('extracted'),reused=names('skipped');
  const tasks=[];
  for(const line of components){
    const raw=line.match(/worker: (\{"event":"extract-task".*\})$/);
    if(!raw)continue;
    const t=JSON.parse(raw[1]);
    if(known.has(t.name)&&finite(t.elapsedMs))tasks.push({name:t.name,elapsedMs:t.elapsedMs});
  }
  return {status:extracted.length?'extracted':reused.length?'reused':'no-components',
    readyMs:Math.round(Number(final[1])*1000),extracted,reused,tasks};
}

let linuxClkTckCache;
function readLinuxClkTck(){
  if(linuxClkTckCache!==undefined)return linuxClkTckCache;
  try{
    const hz=Number(execFileSync('getconf',['CLK_TCK'],{encoding:'utf8',timeout:1500}).trim());
    linuxClkTckCache=Number.isFinite(hz)&&hz>0?hz:100;
  }catch{linuxClkTckCache=100}
  return linuxClkTckCache;
}

async function readLinuxBootTimeSec(){
  try{
    const text=await readFile('/proc/stat','utf8');
    const match=/^btime\s+(\d+)\s*$/m.exec(text);
    const sec=match?Number(match[1]):NaN;
    return Number.isFinite(sec)&&sec>0?sec:NaN;
  }catch{return NaN}
}

export async function parseCreationStartMs(creationId,{
  platform=process.platform,
  bootTimeSec,
  clkTck,
}={}){
  if(creationId==null)return NaN;
  const id=String(creationId).trim();
  if(!id)return NaN;
  if(/^\d{18}$/.test(id))return Number(BigInt(id)/10000n)-62135596800000;
  if(/^\d+$/.test(id)){
    if(platform!=='linux')return NaN;
    const btime=bootTimeSec!==undefined?bootTimeSec:await readLinuxBootTimeSec();
    const hz=clkTck!==undefined?clkTck:readLinuxClkTck();
    if(!Number.isFinite(btime)||btime<=0||!Number.isFinite(hz)||hz<=0)return NaN;
    return btime*1000+Math.round((Number(id)/hz)*1000);
  }
  return Date.parse(id);
}

export async function startupEvidence(runtime){
  try{
    if(!runtime?.pid||!path.isAbsolute(runtime.userDataDir))return {status:'unbound'};
    const start=await parseCreationStartMs(runtime.creationId);
    return parseStartup(await tail(path.join(runtime.userDataDir,'logs','main.log'),4*1024*1024),start);
  }catch{return {status:'unavailable'}}
}

export function instanceEvidence(turn,logs){
  const req=turn?.create_session_http;
  if(!turn?.sessionId||!finite(req?.started_at)||!finite(req.response_at)||req.http_status!==200)return null;
  const valid=logs.filter(l=>l.at>=req.started_at-10&&l.at<=req.response_at+10);
  const created=unique(valid.filter(l=>l.service==='session'&&l.message==='created'&&l.id===turn.sessionId));
  if(!created?.dir||!created.pid||!created.run)return null;
  const instances=valid.filter(l=>l.message==='creating instance'&&l.run===created.run&&l.pid===created.pid&&
    l.dir&&path.normalize(l.dir)===path.normalize(created.dir));
  if(!instances.length)return null; // No record does not prove a cache hit.
  return {instances:instances.length,dualSpelling:new Set(instances.map(l=>l.dir.includes('\\'))).size>1};
}

async function batchInstances(rows){
  const groups=Map.groupBy(rows.filter(r=>r[engineRoot]&&r.turns?.[0]?.create_session_http),r=>r[engineRoot]);
  const result=new Map();
  for(const [root,group] of groups){
    try{
      const start=Math.min(...group.map(r=>r.turns[0].create_session_http.started_at));
      const files=await recentLogs(path.join(root,'production','server','sdk'),'backend',start,AbortSignal.timeout(3000));
      if(files.length>8)continue;
      const logs=[];
      for(const {file} of files){
        for(const line of await tail(file,16*1024*1024)){
          if(!line.includes('creating instance')&&!line.includes('"created"'))continue;
          let v;
          try{v=JSON.parse(line)}catch{continue}
          const at=Date.parse(v.timestamp);
          if(v.schema!=='mobile-coder.log.v1'||at<start-10||typeof v.attributes?.directory!=='string')continue;
          logs.push({at,pid:v.pid,run:v.run_id,id:v.attributes.id,dir:v.attributes.directory,service:v.service,message:v.message});
        }
      }
      for(const row of group)result.set(row,instanceEvidence(row.turns[0],logs));
    }catch{ /* Missing profile, rotation and truncated logs stay unknown. */ }
  }
  return result;
}

function serviceTime(r,requests,server){
  if(!finite(r.responseMs)||r.fromCache||r.responseMs<0)return null;
  const matches=(e,q)=>e.workspaceId===q.workspaceId&&e.method===q.method&&e.route===q.route&&e.status===q.httpStatus&&
    finite(e.durationMs)&&e.durationMs>=0&&e.serverEndMs-e.durationMs>=q.wallTime*1000-8&&e.serverEndMs<=q.wallTime*1000+q.responseMs+8;
  const match=unique(server.filter(e=>matches(e,r)));
  if(!match||requests.some(q=>q!==r&&finite(q.responseMs)&&matches(match,q)))return null;
  return match.durationMs;
}

export function desktopSample(row,requests,server=[]){
  const turn=row.turns?.[0],probe=row.first_send_probe;
  const out={caseId:row.case_id,source:probe?.source,status:probe?.status??'unavailable',requests:[]};
  if(!turn || probe?.status!=='captured')return out;
  if(!finite(probe.clock?.navigationStart)||!finite(probe.clock?.timeOrigin))return {...out,status:'missing-clock'};
  const req=unique(requests.filter(x=>x.requestId===turn.submit_request_id&&x.workspaceId===row.workspaceId&&
    x.method==='POST'&&x.route.endsWith('/prompt_async')));
  if(!req||req.httpStatus!==204||!turn.submit_request_id||!turn.messageID||!turn.sessionId||
      turn.submission_correlation==='ambiguous-http'||probe.events.filter(x=>x.kind==='click').length!==1||
      !finite(turn.submission_http_started_at)||Math.abs(req.wallTime*1000-turn.submission_http_started_at)>10)
    return {...out,status:'unmatched-submit'};
  const stages=calibratedPhases(probe,req,probe.clock);
  const metrics=summarizeFirstSend(stages.events,turn);
  out.status=metrics.status;
  if(metrics.status!=='observed')return out;
  const exit=metrics.clickAt+metrics.clickToDismissMs;
  if(req.wallTime*1000<metrics.clickAt-2||req.wallTime*1000>exit+2||
    turn.submission_http_response_at<turn.submission_http_started_at||exit<metrics.clickAt)return {...out,status:'outside-click'};
  const relevant=requests.filter(r=>r.workspaceId===row.workspaceId&&r.originKey===req.originKey&&
    r.wallTime*1000>=metrics.clickAt-2&&r.wallTime*1000<=exit+2&&/\/(session|snapshot|agent|provider|prompt_async)$/.test(r.route));
  out.requests=relevant.map(r=>({requestId:r.requestId,method:r.method,route:r.route,preflightMs:r.preflightMs,
    elapsedMs:r.responseMs,toSendMs:r.toSendMs,firstByteMs:r.waitHeadersMs,serverMs:serviceTime(r,requests,server)}));
  const bounds=Object.entries(stages.intervals).map(([k,v])=>[k,v&&v.start>=metrics.clickAt&&v.end<=exit+2?v:null]);
  const intervals=Object.fromEntries(bounds);
  const creation=turn.create_session_http;
  const created=unique(relevant.filter(r=>r.method==='POST'&&r.requestId===creation?.request_id&&
    r.httpStatus===200&&!r.failed&&r.route.endsWith('/session')&&finite(r.endTick)&&
    Math.abs(r.wallTime*1000-creation.started_at)<10));
  const bodyDone=created?(created.wallTime+created.endTick-created.timestamp)*1000:null;
  const accepted=finite(req.responseTick)?(req.wallTime+req.responseTick-req.timestamp)*1000:null;
  const gap=(from,to)=>finite(from)&&finite(to)&&to>=from?+(to-from).toFixed(2):null;
  const providers=relevant.filter(r=>r.method==='GET'&&r.route.endsWith('/provider'));
  const diagnostics={
    createBodyToStep3Ms:gap(bodyDone,intervals.step3?.start),
    acceptedToStep5Ms:gap(accepted,intervals.step5?.start),
    snapshotMs:intervals.snapshotBegin?.ms??null,
    providers:providers.map(r=>({view:r.providerView??'unknown',encodedBytes:r.encodedBytes??null,status:r.httpStatus}))
  };
  return {...out,metrics,intervals,diagnostics,correctionMs:stages.correctionMs};
}

export async function desktopEvidence(rows,events,server){
  const eligible=rows.filter(r=>r.first_send_probe);
  if(!eligible.length)return [];
  const requests=networkRequestPhases(events??[]);
  const instances=await batchInstances(eligible);
  return eligible.map(row=>{
    let sample;
    try{sample=desktopSample(row,requests,server)}catch{sample={caseId:row.case_id,status:'unavailable',requests:[]}}
    sample.engine=instances.get(row)??null;
    row.first_send=sample;
    return sample;
  });
}
