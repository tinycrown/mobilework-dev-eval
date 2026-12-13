// Offline comparison. Only read finished traces. Never mix profiles or infer
// missing socket queue times from the number of concurrent CDP requests.
import fs from 'node:fs';
import path from 'node:path';
import {analyzeNetworkTimeline,networkRequestPhases} from '../src/network-analysis.mjs';
import {percentiles,socketAnalysis} from '../src/socket-analysis.mjs';

const root=fs.realpathSync(process.argv[2]);
const loc=p=>path.join(root,p);
const text=p=>fs.readFileSync(loc(p),'utf8').replace(/^\uFEFF/,'');
const json=p=>JSON.parse(text(p));
const lines=p=>text(p).trim().split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
const save=(p,data)=>fs.writeFileSync(loc(p),JSON.stringify(data,null,2)+'\n');
const trace=fs.existsSync(loc('socket-phases.ndjson'))?lines('socket-phases.ndjson'):[];
const serverEvents=lines('server-timing.ndjson');
const output={groups:[],units:'ms',quantile:'nearest rank',
  notes:['Workload includes setup, active task and settlement. Idle probes run separately.',
    'Socket timings are a matched subset. Group stalls refer to explicit Chromium per-group limit events.',
    'Server aggregates include direct probes. Never subtract aggregate quantiles to estimate queueing.']};
function analyze(dir,otherProfile=false){
  const ev=lines(dir+'/network-timeline.ndjson');
  if(ev[0]?.kind!=='start'||ev.at(-1)?.kind!=='end')throw Error('Incomplete timeline '+dir);
  const options=otherProfile?{}:{serverEvents};
  const a=analyzeNetworkTimeline(ev,options);
  const rows=networkRequestPhases(ev,options);
  const {joins,...pool}=socketAnalysis(rows,otherProfile?[]:trace);
  if(joins.length)save(dir+'/socket-matches.json',{...pool,joins});
  const start=ev[0].wallTime,end=ev.at(-1).wallTime;
  const keys=['summaryGet','summaryOptions','workspaceList','permissions'];
  const stats={dir,start,end,seconds:+(end-start).toFixed(3),dropped:ev.at(-1).dropped,
    requests:a.overall.requests,options:a.options.requests,protocols:a.connections.protocols,
    concurrency:a.concurrency,approvals:a.approvals,socketMatches:pool.matched,groupLimit:pool.groupLimit,longest:pool.longest,
    http409:rows.filter(r=>r.httpStatus===409).length,
    conflictSamples:a.conflictSamples,
    conflictGroups:[...Map.groupBy(rows.filter(r=>r.httpStatus===409),r=>JSON.stringify([r.route,r.workspaceId]))]
      .map(([,rs])=>({route:rs[0].route,workspaceId:rs[0].workspaceId,count:rs.length,
        intervals:percentiles(rs.slice(1).map((r,i)=>(r.timestamp-rs[i].timestamp)*1000)),
        waitHeadersMs:percentiles(rs.map(r=>r.waitHeadersMs))})),
    ...Object.fromEntries(keys.map(k=>[k,{...a[k],handler:a.server?.[k]?.durationMs}]))};
  const list=rows.filter(r=>!r.sse&&r.method!=='OPTIONS'&&Number.isFinite(r.toSendMs));
  const stalled=list.filter(r=>r.toSendMs>=3000);
  const match=r=>joins.find(x=>r.requestId===x.requestId&&r.hop===x.hop);
  stats.slowBeforeSend=stalled.map(r=>({requestId:r.requestId,route:r.route,method:r.method,wallTime:r.wallTime,
    toSendMs:r.toSendMs,waitHeadersMs:r.waitHeadersMs,poolMs:match(r)?.poolMs,groupLimit:match(r)?.stalledGroup,
    inFlightSummary:rows.filter(s=>s.route.endsWith('/deliverables-summary')&&s.method==='GET'&&s.timestamp<r.timestamp&&
      s.originKey===r.originKey&&(!s.endTick||s.endTick>r.timestamp)).length}));
  for(const [k,v] of Object.entries({summaryGet:'GET /workspace/:id/deliverables-summary',
    summaryOptions:'OPTIONS /workspace/:id/deliverables-summary',workspaceList:'GET /workspaces',
    permissions:'POST /workspace/:id/mobilecoder/permission/:id/reply'}))stats[k].pool=pool.byRoute[v]??null;
  return {stats,rows,match};
}
for(const n of [0,10,30,60]){
  const base='qa'+n;
  const trial=fs.readdirSync(loc(base)).filter(x=>/^\d{4}-/.test(x));
  if(trial.length!==1)throw Error('Expected one campaign in '+base);
  const dir=base+'/'+trial[0],run=json(dir+'/run.json');
  const inventory=run.workspaceInventory;
  if(inventory?.qaCount!==n||inventory.total!==n+1)throw Error('Unexpected baseline '+base);
  const {stats:workload,rows,match}=analyze(dir);
  if(fs.existsSync(loc('message-409-causes.json'))){
    for(const e of json('message-409-causes.json')){
      const conflict=rows.find(r=>r.requestId===e.id&&r.route==='/workspace/:id/sessions/:id/messages'&&
        r.workspaceId===e.workspaceId&&r.httpStatus===409&&Math.abs(r.wallTime*1000-Date.parse(e.at))<15000);
      if(conflict&&/^MW\d{9}$/.test(e.code)&&['registry_stale','execution_identity_stale'].includes(e.causeCode))
        workload.conflictSamples.push({requestId:e.id,workspaceId:e.workspaceId,code:e.code,causeCode:e.causeCode,source:'separate-cdp'});
    }
  }
  for(const p of workload.approvals){
    const pre=rows.find(r=>r.requestId===p.preflightRequestId);
    p.postPool=match(p)??null;
    p.preflightPool=pre?match(pre)??null:null;
  }
  const idle=analyze('probe'+n).stats;
  const probes=lines(idle.dir+'/pairs.ndjson');
  const ok=probes.filter(p=>p.browser.status===200&&p.direct.count===n+2);
  const paired={attempted:probes.length,matched:ok.length,
    browser:percentiles(ok.map(p=>p.browser.ms)),direct:percentiles(ok.map(p=>p.direct.ms)),
    worstBrowserPair:ok.sort((a,b)=>b.browser.ms-a.browser.ms)[0]};
  const cap=json(dir+'/capture-stats.json').networkTimeline;
  const result=json(dir+'/cases/OPS-C03/result.json');
  output.groups.push({n,inventory,run:dir,counts:run.counts,model:result.turns[0]?.requested_model,
    sentTo204:run.flowMetrics?.byChannel?.desktop?.stages?.submitToAccepted?.p50Ms??null,
    capture:cap,workload,idle,paired});
}
if(fs.existsSync(loc('prior-passive/network-timeline.ndjson')))
  output.reference=analyze('prior-passive',true).stats;
if(fs.existsSync(loc('burst/interval.json'))){
  const {rows,match}=analyze('burst');
  output.burst=lines('burst/pairs.ndjson').map(({n,renderer,direct})=>{
    const {start,end,success,sentinel}=renderer;
    const window=rows.filter(r=>r.wallTime*1000>=start-5&&r.wallTime*1000<=end+5);
    const get=window.filter(r=>r.method==='GET'&&r.route.endsWith('/deliverables-summary'));
    const options=window.filter(r=>r.method==='OPTIONS'&&r.route.endsWith('/deliverables-summary'));
    const sent=window.filter(r=>r.route==='/workspaces'&&r.method==='GET'&&Math.abs(r.wallTime*1000-sentinel.at)<12);
    const row=sent.length===1?sent[0]:null;
    const socket=row?match(row):null;
    const pre=row?.preflightRequestId?rows.find(r=>r.requestId===row.preflightRequestId):null;
    const preSocket=pre?match(pre):null;
    const poolTotalMs=socket&&(!row.preflightCount||preSocket)&&(!pre||pre.endTick<=row.sendTick)
      ? Number((socket.poolMs+(preSocket?.poolMs??0)).toFixed(3)):null;
    const skewMs=direct.at-sentinel.at;
    return {n,start,end,success,observed:get.length,options:options.length,
      valid:success===n&&get.length===n&&sentinel.status===200&&direct.count===62&&Math.abs(skewMs)<=25&&!!row,
      browserMs:sentinel.ms,directMs:direct.ms,skewMs,toSendMs:row?.toSendMs,waitHeadersMs:row?.waitHeadersMs,
      preflightMs:row?.preflightMs,preflightPoolMs:preSocket?.poolMs,preflightStalled:preSocket?.stalledGroup,
      poolMs:socket?.poolMs,poolTotalMs,stalledGroup:socket?.stalledGroup,requestId:row?.requestId};
  });
}
save('summary.json',output);
for(const {n,workload:w,idle,paired,counts} of output.groups)
  console.log(n,'flow/business',counts.flowCompleted,counts.businessPassed,'approvals',w.permissions.requests,
    'summary P95 send/wait/handler',w.summaryGet.toSendMs.p95,w.summaryGet.waitHeadersMs.p95,w.summaryGet.handler?.p95,
    'idle P95 send/wait',idle.summaryGet.toSendMs.p95,idle.summaryGet.waitHeadersMs.p95,'pairs',paired.matched);
