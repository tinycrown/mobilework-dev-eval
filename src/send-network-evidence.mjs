// Offline joins only. Never infer a socket from "the nearest request" or from a route alone.
import {summarizeSocketOccupancy} from './socket-lifecycle.mjs';
const ms=x=>Number.isFinite(x)?Number((x*1000).toFixed(3)):null;
export function matchSocket(req,res,sockets){
  if(!res?.connectionId||!Number.isFinite(res.timing?.requestTime))return null;
  const hits=sockets.filter(a=>a.kind==='request'&&a.method===req.method&&a.route===req.route&&
    a.workspaceId===req.workspaceId&&Math.abs(a.start-res.timing.requestTime)<0.005&&
    a.segments?.some(t=>t.socket===res.connectionId));
  return hits.length===1?hits[0]:null;
}
export function sendNetwork(sample,events,trace,sockets,server){
  const {tag,metrics:m,intervals,workspaceId,requestId}=sample;
  const click=m.clickAt,exit=click+m.clickToDismissMs;
  if(!Number.isFinite(click)||!Number.isFinite(m.clickToDismissMs))throw Error('No overlay window for '+tag);
  const requests=events.filter(e=>e.kind==='request');
  const post=requests.find(e=>e.requestId===requestId&&e.workspaceId===workspaceId&&e.method==='POST'&&e.route.endsWith('/prompt_async'));
  if(!post)throw Error('Submission missing from timeline '+tag);
  const inOverlay=r=>r.wallTime*1000>=click-2&&r.wallTime*1000<exit;
  const same=r=>r.workspaceId===workspaceId&&r.originKey===post.originKey;
  const relevant=requests.filter(r=>same(r)&&r.method!=='OPTIONS'&&inOverlay(r));
  const active=requests.filter(r=>r.originKey===post.originKey&&inOverlay(r));
  const thread=trace.analysis.windowCorrelations.filter(w=>w.id.startsWith(tag+'/'));
  function diagnose(r){
    const res=events.find(e=>e.kind==='response'&&e.requestId===r.requestId&&e.hop===r.hop);
    const timing=res?.timing;
    const srv=server.filter(e=>e.workspaceId===workspaceId&&r.route===e.route&&e.method===r.method&&
      e.status===res?.httpStatus&&e.serverEndMs>r.wallTime*1000-8&&e.serverEndMs<=res.wallTime*1000+8);
    const socket=matchSocket(r,res,sockets),pools=[];
    for(const seg of socket?.segments??[]){
      const waitMs=ms(seg.poolEnd-seg.poolStart);
      if(!Number.isFinite(seg.poolStart)||!Number.isFinite(seg.poolEnd)||waitMs<0)continue;
      const occupation=[];
      if(waitMs>100){
        for(const fraction of [.1,.5,.9]){
          const at=seg.poolStart+(seg.poolEnd-seg.poolStart)*fraction;
          const x=summarizeSocketOccupancy(sockets,at);
          occupation.push({fraction,at,confidence:x.confidence,ambiguous:x.ambiguousCount,unknown:x.unknownReleaseCount,
            observed:x.occupiedCount,sse:x.sseCount,holders:x.holders});
        }
      }
      pools.push({waitMs,socket:seg.socket,occupation});
    }
    const before=ms(timing?.requestTime-r.timestamp);
    return {requestId:r.requestId,method:r.method,route:r.route,status:res?.httpStatus,
      relativeMs:ms(r.wallTime-click/1000),elapsedMs:ms(res?.timestamp-r.timestamp),beforeRequestTimeMs:before,
      toSendMs:timing?.sendStart>=0?ms(timing.requestTime-r.timestamp+timing.sendStart/1000):null,
      firstByteMs:timing?.receiveHeadersStart>=0&&timing.sendEnd>=0?ms((timing.receiveHeadersStart-timing.sendEnd)/1000):null,
      receivedByObserverMs:ms(Date.parse(r.observedAt)/1000-r.wallTime),
      serverMs:srv.length===1?srv[0].durationMs:null,serverCandidates:srv.length,source:socket?.source??null,pools};
  }
  const details=relevant.map(r=>{
    const opts=requests.filter(e=>same(e)&&e.method==='OPTIONS'&&e.route===r.route&&e.initiatorRequestId===r.requestId);
    const a=diagnose(r);
    if(opts.length===1){
      a.beforeOptionsMs=ms(opts[0].timestamp-r.timestamp);
      a.preflight=diagnose(opts[0]);
      const id=tag+'/preflight-'+r.requestId;
      const renderer=thread.find(w=>w.id===id&&w.coverageStatus==='full');
      if(renderer&&!trace.meta.loss){
        const busy=name=>{
          const hits=trace.browserThreads?.filter(t=>t.threadName===name)??[];
          const match=hits.length===1?hits[0].windowCorrelations.find(w=>w.id===id):null;
          return Number.isFinite(match?.observedBusyMs)?match.observedBusyMs:null;
        };
        a.beforeOptionsThreadMs={renderer:renderer.observedBusyMs,browser:busy('CrBrowserMain'),io:busy('Chrome_IOThread')};
      }
    }
    return a;
  });
  const counts={};
  for(const r of relevant)counts[r.method+' '+r.route]=(counts[r.method+' '+r.route]||0)+1;
  return {tag,workspaceId,history:sample.history,requestId,metrics:m,intervals,terminal:sample.terminal,
    startToPhaseMs:ms((intervals.step1?.start-click)/1000),clearToDismissMs:ms((exit-intervals.step5?.end)/1000),
    captureLoss:trace.meta.loss,thread,counts,currentWorkspace:details,sameOriginRequests:active.length,
    backgroundSummaries:active.filter(e=>e.route.endsWith('/deliverables-summary')&&e.workspaceId!==workspaceId).length};
}

