// Optional, dedicated lab profile only. Observe Chromium's netlog category.
// Input trace chunks stay in memory. Emit timing/IDs for the bound local server
// only. Never write raw trace payloads, netlog headers, URLs, or HTTP bodies.
import path from 'node:path';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {connectSocket,loopbackUrl} from '../src/lib-cdp.mjs';
import {inspectProduct} from '../src/product.mjs';
import {serverApi} from '../src/dev-client.mjs';
import {routeMeta} from '../src/network-timeline.mjs';

const dir=path.resolve(process.argv[2]);
const q=JSON.parse(fs.readFileSync(path.join(dir,'instance.json'),'utf8'));
const signal=AbortSignal.timeout(40*60000);
const product=await inspectProduct(q,{signal});
if(!product.desktopRuntime || product.desktopRuntime.pid!==q.pid ||
  path.relative(product.desktopRuntime.userDataDir,q.electronUserData) || !path.basename(q.electronUserData).startsWith('mw-eval-ladder-'))throw Error('QA profile mismatch');
const base=loopbackUrl(q.cdpUrl);
const [tabs,version]=await Promise.all(['list','version'].map(key=>fetch(new URL('/json/'+key,base),{signal,redirect:'error'}).then(r=>r.json())));
const tab=tabs.find(t=>t.type==='page'&&t.url.startsWith(q.rendererOrigin+'/'));
const page=await connectSocket(tab.webSocketDebuggerUrl,()=>{},signal);
const {origin}=await serverApi(page,signal,6000);
page.close();
const output=fs.createWriteStream(path.join(dir,'socket-phases.ndjson'),{flags:'ax'});
const write=data=>output.write(JSON.stringify(data)+'\n');
let windowEnd,loss,sourceCount=0;
const entries=new Map(),controllers=new Map(),jobs=new Map();
const c=await connectSocket(version.webSocketDebuggerUrl,(event,args)=>{
  if(event==='Tracing.tracingComplete'){loss ||= !!args.dataLossOccurred;windowEnd?.();return;}
  if(event!=='Tracing.dataCollected')return;
  for(const e of args.value){
    if(e.cat!=='netlog'||!Number.isFinite(e.ts)||!Number.isSafeInteger(Number(e.id)))continue;
    const id=Number(e.id),tick=e.ts/1e6,p=e.args?.params,dep=p?.source_dependency?.id;
    if(e.name==='URL_REQUEST_START_JOB'&&e.ph==='b'&&p?.url?.startsWith(origin+'/')&&/^(GET|OPTIONS|POST|PUT|HEAD|DELETE|PATCH)$/.test(p.method)){
      const meta=routeMeta(p.url,p.method);
      if(!meta)continue;
      entries.set(id,{kind:'request',source:id,method:p.method,route:meta.route,workspaceId:meta.ids.workspaceId,
        permissionId:meta.ids.permissionId,start:tick,segments:[]});
    }
    const r=entries.get(id);
    if(e.name==='HTTP_STREAM_JOB_CONTROLLER_BOUND'&&r&&Number.isSafeInteger(dep))controllers.set(dep,r);
    if(e.name==='HTTP_STREAM_REQUEST_STARTED_JOB'&&controllers.has(id)&&Number.isSafeInteger(dep)){
      const x={id:dep};controllers.get(id).segments.push(x);jobs.set(dep,x);
    }
    if(r&&e.name==='HTTP_TRANSACTION_SEND_REQUEST'&&e.ph==='b')r.sent=tick;
    if(r&&e.name==='REQUEST_ALIVE'&&e.ph==='e')r.end=tick;
    const s=jobs.get(id);
    if(!s)continue;
    if(e.name==='SOCKET_POOL'&&e.ph==='b')s.poolStart=tick;
    if(e.name==='SOCKET_POOL'&&e.ph==='e')s.poolEnd=tick;
    if(e.name==='SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP')s.stalledGroup=tick;
    if(e.name==='SOCKET_POOL_STALLED_MAX_SOCKETS')s.stalledGlobal=tick;
    if(e.name==='SOCKET_POOL_REUSED_AN_EXISTING_SOCKET')s.reused=true;
    if(e.name==='SOCKET_POOL_BOUND_TO_SOCKET'&&Number.isSafeInteger(dep)){s.bound=tick;s.socket=dep;}
  }
},signal);
let stopping=false;
process.on('SIGINT',()=>{stopping=true;});
try{
  for(let k=1;k<=80&&!signal.aborted&&!stopping;k++){
    if(fs.existsSync(path.join(dir,'stop-tracing')))break;
    loss=false;
    const done=new Promise(resolve=>windowEnd=resolve),start=Date.now();
    await c.send('Tracing.start',{categories:'-*,netlog',transferMode:'ReportEvents',options:'record-until-full'});
    for(let i=0;i<30&&!stopping&&!fs.existsSync(path.join(dir,'stop-tracing'));i++)await delay(1000);
    await c.send('Tracing.end');
    let timeout;
    try{await Promise.race([done,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Incomplete trace')),15000)})]);}
    finally{clearTimeout(timeout);}
    const end=Date.now();
    write({kind:'window',k,start,end,loss,requests:entries.size});
    for(const r of entries.values())write({...r,k,loss});
    sourceCount+=entries.size;
    jobs.clear();entries.clear();controllers.clear();
    if(k%4===1)console.log('QA socket windows',k,'records',sourceCount,'loss',loss);
  }
}finally{c.close();output.end();}
