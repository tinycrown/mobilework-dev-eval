// Join the optional, isolated Chromium trace to CDP. A URL alone is not a
// request identity. Source IDs in a trace are independent of CDP request IDs.
const finite=Number.isFinite;
const ms=v=>Math.round(v*1000000)/1000;
export function percentiles(values){
  const a=values.filter(finite).sort((x,y)=>x-y);
  const p=n=>a.length?Number(a[Math.ceil(a.length*n)-1].toFixed(3)):null;
  return {count:a.length,p50:p(.5),p95:p(.95),max:p(1)};
}

function joinKey(r,socket){
  return JSON.stringify([r.method,r.route,r.workspaceId??null,r.permissionId??null,socket]);
}
export function socketAnalysis(rows,trace){
  const index=new Map();
  const invalid=new Set(trace.filter(x=>x.kind==='window'&&x.loss).map(x=>x.k));
  for(const x of trace){
    if(x.kind!=='request'||x.loss||invalid.has(x.k)||!finite(x.sent)||!finite(x.start))continue;
    const socket=x.segments.at(-1)?.socket;
    if(!socket)continue;
    const key=joinKey(x,socket);
    if(!index.has(key))index.set(key,[]);
    index.get(key).push(x);
  }
  const candidates=new Map(),counts=new Map();
  for(const r of rows){
    if(!r.connectionId||!finite(r.sendTick))continue;
    const found=(index.get(joinKey(r,r.connectionId))||[]).filter(x=>Math.abs(x.sent-r.sendTick)<=.002);
    if(found.length!==1)continue;
    const [one]=found;
    candidates.set(r,one);
    counts.set(one,1+(counts.get(one)??0));
  }
  const joins=[];
  for(const [r,x] of candidates){
    if(counts.get(x)!==1)continue;
    // On internal retries only count known intervals. Union protects against
    // overlapping connection jobs. Pool time can include opening a connection.
    const ranges=x.segments.filter(s=>finite(s.poolStart)&&finite(s.bound)&&s.bound>=s.poolStart&&
      s.poolStart>=r.timestamp-.002&&s.bound<=x.sent+.002).sort((a,b)=>a.poolStart-b.poolStart);
    if(!ranges.length)continue;
    let end=-Infinity,sum=0;
    for(const s of ranges){
      sum+=Math.max(0,s.bound-Math.max(end,s.poolStart));
      end=Math.max(end,s.bound);
    }
    joins.push({requestId:r.requestId,hop:r.hop,wallTime:r.wallTime,method:r.method,route:r.route,source:x.source,k:x.k,
      socket:r.connectionId,toSendMs:r.toSendMs,waitHeadersMs:r.waitHeadersMs,poolMs:ms(sum),
      stalledGroup:ranges.some(s=>finite(s.stalledGroup)),stalledGlobal:ranges.some(s=>finite(s.stalledGlobal))});
  }
  const summary=list=>({matched:list.length,groupLimit:list.filter(x=>x.stalledGroup).length,
    globalLimit:list.filter(x=>x.stalledGlobal).length,poolMs:percentiles(list.map(x=>x.poolMs)),
    longest:list.filter(x=>x.stalledGroup).sort((a,b)=>b.poolMs-a.poolMs)[0]??null});
  return {...summary(joins),byRoute:Object.fromEntries([...Map.groupBy(joins,r=>r.method+' '+r.route)].map(([k,list])=>[k,summary(list)])),joins};
}
