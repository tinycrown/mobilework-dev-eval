// Dedicated first-send measurement. One fresh session per sample, no follow-up and no model substitution.
// node --max-old-space-size=6144 scripts/send-matrix.mjs QA_DIR 0|10|30|60 [n] [offset]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {inspectProduct} from '../src/product.mjs';
import {loadConfig} from '../src/config.mjs';
import {connectDev,serverApi,sameServerBinding} from '../src/dev-client.mjs';
import {exerciseDesktopJob} from '../src/dev-turn.mjs';
import {connectSocket,loopbackUrl,evaluate} from '../src/lib-cdp.mjs';
import {createNetworkTimeline,routeMeta} from '../src/network-timeline.mjs';
import {continuousTraceSession,continuousTraceConfig} from '../src/continuous-trace.mjs';
import {createTraceWindow} from '../src/trace-window.mjs';
import {createSocketLifecycleTracker} from '../src/socket-lifecycle.mjs';
import {analyzeMainThreadTrace} from '../src/mainthread-trace.mjs';
import {attachStages,calibratedPhases,rendererClock} from '../src/send-stage-probe.mjs';
import {summarizeFirstSend} from '../src/first-send-metrics.mjs';

const [folder,level,reps='5',from='0']=process.argv.slice(2);
const tier=Number(level),offset=Number(from),n=Number(reps);
if(![0,10,30,60].includes(tier)||!Number.isInteger(n)||n<1||!Number.isInteger(offset)||offset<0||offset+n>5)
  throw Error('Invalid tier or repetition count');
const dir=fs.realpathSync(folder),batch=path.join(dir,'n'+level+'-r'+(offset+1));
const get=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const save=(p,data)=>fs.writeFileSync(p,JSON.stringify(data,null,2)+'\n');
const q=get(path.join(dir,'instance.json'));
const signal=AbortSignal.timeout(1800000);
const cfg=await loadConfig(path.join(dir,'runtime.json'),{});
cfg.runDir=dir;
const prod=await inspectProduct(q,{signal}),profile=fs.realpathSync(q.electronUserData);
if(!prod.desktopRuntime||prod.desktopRuntime.pid!==q.pid||path.relative(profile,fs.realpathSync(prod.desktopRuntime.userDataDir))||
   path.relative(profile,fs.realpathSync(cfg.electronUserData))||path.relative(fs.realpathSync(os.tmpdir()),path.dirname(profile))||
   !path.basename(profile).startsWith('mw-eval-ladder-')||cfg.cdpUrl!==q.cdpUrl)throw Error('QA PID or directory mismatch');
const base=loopbackUrl(q.cdpUrl);
const [pages,version]=await Promise.all(['list','version'].map(key=>fetch(new URL('/json/'+key,base),{redirect:'error',signal}).then(r=>r.json())));
const tabs=pages.filter(t=>t.type==='page'&&t.url.startsWith(q.rendererOrigin+'/')&&!t.url.includes('overlay.html'));
if(tabs.length!==1)throw Error('QA window unavailable or ambiguous');
const tab=tabs[0];
let timeline,scriptId,scriptRevision,api,cdp,desktop,trace,tracker,first,win;
const client=await connectSocket(tab.webSocketDebuggerUrl,(method,p)=>{
 if(method==='Debugger.scriptParsed'&&p.url===q.rendererOrigin+q.rendererBundle){
   scriptId=p.scriptId;
   scriptRevision=p.hash;
 }
 timeline?.observe(method,p);
},signal);
const ev=(fn,...args)=>evaluate(client,'('+fn.toString()+')(...'+JSON.stringify(args)+')',{timeoutMs:10000,signal});
async function inventory(){
  const current=await serverApi(client,signal,12000);
  if(!sameServerBinding(api,current))throw Error('Server identity changed');
  const d=await current.request('GET','/workspaces');
  const items=d.items??d.workspaces;
  if(!Array.isArray(items)||items.filter(w=>w.isDefault).length!==1)throw Error('Unknown default workspace');
  const qa=items.filter(w=>!w.isDefault);
  for(const w of qa){
    const rel=path.relative(dir,fs.realpathSync(w.path));
    if(!w.name?.startsWith('QA ')||!rel||rel.startsWith('..')||path.isAbsolute(rel)||w.workspaceType==='remote')throw Error('Non-QA workspace present');
  }
  return qa;
}
async function checkIdle(){
  const ok=await ev(()=>!document.hidden&&!location.hash.startsWith('#/login')&&
    !document.querySelector('[data-lexical-editor=true][contenteditable=true]')?.innerText.trim()&&
    ![...document.querySelectorAll('button[aria-label="停止"]')].some(e=>e.getClientRects().length));
  if(!ok)throw Error('Window not idle or not visible');
}
async function verifyEnd(ws,t){
  if(!t?.sessionId||!t.messageID||!t.operationId||t.submission_http_status!==204||t.submission_correlation==='ambiguous-http')
    throw Error('Receipt missing or ambiguous');
  const route='/workspace/'+encodeURIComponent(ws)+'/mobilecoder/session/'+encodeURIComponent(t.sessionId)+'/message';
  for(let i=0;i<90;i++){
    const msgs=await api.request('GET',route);
    const users=msgs.filter(m=>m.info.sessionID===t.sessionId&&m.info.role==='user');
    if(users[0]?.info.id!==t.messageID||users.slice(1).some(m=>!m.parts.length||m.parts.some(p=>!p.synthetic)))throw Error('Unrelated or missing user turn');
    const replies=users.map(u=>msgs.filter(m=>m.info.parentID===u.info.id&&m.info.sessionID===t.sessionId&&m.info.role==='assistant'&&!m.info.summary).at(-1));
    if(replies.every(a=>a?.info.time?.completed&&(a.info.error||a.info.finish&&!['tool-calls','unknown'].includes(a.info.finish)))){
      await checkIdle();
      return {userCount:users.length,verifiedAt:Date.now(),guard:replies.some(a=>a.parts.some(p=>p.type==='text'&&p.text?.includes('MB01'))),
        replies:replies.map(a=>({id:a.info.id,parentId:a.info.parentID,finish:a.info.finish,error:!!a.info.error}))};
    }
    await sleep(750);
  }
  throw Error('Unsettled engine turn');
}
const windows=[],results=[];
function align(tag,stages,t,params){
  const req=params.find(e=>e.requestId===t.submit_request_id&&e.kind==='request');
  if(!req)return;
  const delta=req.timestamp-req.wallTime;
  const add=(label,start,end)=>{
    if(Number.isFinite(start)&&Number.isFinite(end)&&end>start)windows.push({id:tag+'/'+label,startSec:start,endSec:end});
  };
  for(const [id,x] of Object.entries(stages.intervals))if(x)add(id,x.start/1000+delta,x.end/1000+delta);
  const click=stages.events.find(e=>e.kind==='click'),end=stages.events.find(e=>e.kind==='dismiss');
  if(click&&end)add('overlay',click.at/1000+delta,end.at/1000+delta);
  if(click&&stages.intervals.step1)add('beforeSteps',click.at/1000+delta,stages.intervals.step1.start/1000+delta);
  for(const r of params.filter(e=>e.kind==='request'&&['GET','POST'].includes(e.method)&&e.workspaceId===req.workspaceId&&
      e.wallTime*1000>=(click?.at??t.submitted_at)-3&&e.wallTime*1000<=(end?.at??t.ended_at)&&/\/(snapshot|agent|provider|session|prompt_async)$/.test(e.route))){
    const opt=params.filter(e=>e.method==='OPTIONS'&&e.kind==='request'&&e.initiatorRequestId===r.requestId&&e.route===r.route&&e.workspaceId===r.workspaceId&&e.originKey===r.originKey);
    if(opt.length===1)add('preflight-'+r.requestId,r.timestamp,opt[0].timestamp);
  }
}
async function measure(workspace,i){
  await checkIdle();
  const tag='n'+tier+'-'+(i+1);
  const folder=path.join(batch,tag);
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(folder,'turns'));
  const job={case_id:'SES-02',title:'首发分段测量',run_id:randomUUID(),folder,workspace,
    input_dir:path.join(workspace,'inputs'),output_dir:path.join(workspace,'output'),
    result_path:path.join(folder,'result.json'),permission_mode:'full',timeout_s:180,inputs:[],
    attachments:[],expected:{files:[]},prompts:['测试柜编号为 BOX-281，请回复收到。']};
  for(const f of [job.input_dir,job.output_dir])fs.mkdirSync(f,{recursive:true});
  const row={turns:[],case_id:job.case_id,status:'running',started_at:Date.now()};
  const persist=async()=>save(job.result_path,row);
  let finish,stages,error,clock;
  try{
    await desktop.run(job,row,{signal:AbortSignal.timeout(job.timeout_s*1000),save:persist,exercise:ctx=>
      exerciseDesktopJob({...ctx,onCheckpoint:async name=>{
        if(name==='workspace-ready'){
          clock=await rendererClock(client,ctx.signal);
          finish=await attachStages(client,scriptId,ctx.signal,scriptRevision);
          // Registration, route binding and a fully mounted draft are separate events.
          // This is a read-only gate. Leave guided setup to the existing QA handler.
          const until=Date.now()+20000;
          let ready=false;
          do{
            ready=await ev(id=>{
              if(location.hash.split('?')[0]!=='#/workspace/'+id+'/session')throw Error('Unexpected draft route');
              const visible=e=>e.getClientRects().length&&!e.closest('[aria-hidden=true],[data-closed]');
              return [...document.querySelectorAll('[role=dialog]')].some(visible)||
                [...document.querySelectorAll('[data-home-guide=composer] button[aria-label="权限"]:not(:disabled)')].filter(visible).length===1;
            },ctx.ws.id);
            if(!ready)await sleep(250);
          }while(!ready&&Date.now()<until);
          if(!ready)throw Error('Draft controls not mounted');
        }
      }})});
  }catch(e){error=e;row.diagnostic=e.code??e.name}
  finally{
    row.ended_at=Date.now();
    row.status=error?'interrupted':'finished';
    await persist();
    if(finish){
      stages=await finish();
      save(path.join(folder,'stage.json'),stages);
    }
  }
  // An independently confirmed later model failure is not a missing first-send.
  // Keep the failed turn and only continue when the exact request has settled.
  const lateError=error?.message?.startsWith('引擎返回错误 ')&&row.turns[0]?.engine_terminal_observed_at;
  if(error&&error.code!=='DESKTOP_SYNTHETIC_GUARD_RESPONSE'&&!lateError)throw error;
  const t=row.turns[0],terminal=await verifyEnd(row.workspaceId,t);
  if(lateError&&!terminal.replies.some(a=>a.error))throw error;
  const after=await inventory();
  if(after.length!==tier+1||!after.some(w=>w.id===row.workspaceId&&!path.relative(workspace,w.path)))
    throw Error('Workspace count or identity mismatch');
  const params=fs.readFileSync(path.join(batch,'network-timeline.ndjson'),'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));
  if((await rendererClock(client,signal)).timeOrigin!==clock.timeOrigin)throw Error('Navigation changed during observation');
  stages=calibratedPhases(stages,params.find(p=>p.requestId===t.submit_request_id&&p.kind==='request'),clock);
  save(path.join(folder,'calibrated.json'),stages);
  align(tag,stages,t,params);
  const metrics=summarizeFirstSend(stages.events,t);
  const entry={tag,history:after.length-1,terminal,metrics,workspaceId:row.workspaceId,correctionMs:stages.correctionMs,
    sessionId:t.sessionId,requestId:t.submit_request_id,intervals:stages.intervals};
  results.push(entry);
  save(path.join(batch,'samples.json'),results);
  console.log(tag,terminal.guard?'guard':'terminal',metrics.status,Object.values(stages.intervals).map(x=>x?.ms));
  if(!stages.intervals.step4||!windows.some(w=>w.id===tag+'/step4'))throw Error('Stage or network clock unavailable');
  await sleep(1000);
}
async function drain(){
  win.setFocusWindows(windows);
  let failed=false;
  try{await win.identify(client,AbortSignal.timeout(5000),true)}catch{failed=true}
  const end=Date.now();
  const rec=await trace.stop(cdp,780000);
  rec.transferMs=Date.now()-end;
  if(failed)rec.loss=true;
  const {meta,spans,browserThreads}=win.finish({k:1,start:first,end,...rec});
  const loss=Boolean(rec.loss||meta.loss);
  const records=[...tracker.flushWindow(1,{start:first,end,loss}),...tracker.flushAllRemaining(1,{loss})];
  fs.writeFileSync(path.join(batch,'socket-phases.ndjson'),records.map(x=>JSON.stringify(x)+'\n').join(''));
  const analysis=analyzeMainThreadTrace(loss?[]:spans,{longTaskThresholdMs:50,focusWindows:windows,
    traceWindows:[meta],preNormalized:true,targetPid:meta.targetPid,targetTid:meta.targetTid});
  save(path.join(batch,'mainthread.json'),{meta,recording:rec,windows,browserThreads,analysis});
  console.log('drain',Date.now()-end,'ms','loss',loss,'events',records.length,'windows',windows.length);
  if(loss)throw Error('Trace incomplete');
}
try{
  api=await serverApi(client,signal,15000);
  await checkIdle();
  const before=await inventory();
  const target=path.join(dir,'target-'+tier);
  const exists=before.some(w=>!path.relative(target,w.path));
  if(before.length!==tier+Number(exists)||offset>0&&!exists)throw Error('Unexpected tier');
  const plan=[target,...Array.from({length:4},(_,i)=>tier?path.join(dir,'history','ws-'+(tier-i)):target)];
  for(const f of plan){
    if(f!==target&&!before.some(w=>!path.relative(f,w.path)))throw Error('Missing history workspace');
    if(fs.existsSync(f)&&path.relative(f,fs.realpathSync(f)))throw Error('Unexpected workspace alias');
  }
  fs.mkdirSync(batch);
  timeline=createNetworkTimeline({dir:batch});
  await client.send('Network.enable');
  await client.send('Performance.enable');
  await client.send('Debugger.enable',{},{signal,timeoutMs:15000});
  if(!scriptId)throw Error('Renderer script not identified');
  desktop=await connectDev(cfg,{signal});
  tracker=createSocketLifecycleTracker({origin:api.origin,routeMeta});
  win=createTraceWindow({continuous:true});
  trace=continuousTraceSession(continuousTraceConfig({includeMainThread:true,bufferMb:768}),events=>{
    for(const e of events)if(e.cat==='netlog')tracker.observeEvent(e,1);else win.observe(e);
  },sample=>fs.appendFileSync(path.join(batch,'buffer.ndjson'),JSON.stringify(sample)+'\n'));
  cdp=await connectSocket(version.webSocketDebuggerUrl,trace.observe,signal);
  first=Date.now();
  await trace.start(cdp,signal);
  try{
    await sleep(650);
    await win.identify(client,signal);
    for(let i=offset;i<offset+n;i++)await measure(plan[i],i);
  }finally{await drain()}
}finally{
  desktop?.close();
  cdp?.close();
  client.close();
  if(timeline)save(path.join(batch,'network-stats.json'),await timeline.close());
}

