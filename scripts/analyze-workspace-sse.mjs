// Offline only. Select an interval using the result.json workspaceId and the
// last SSE response, then bind to NetLog socket IDs on the same origin.
import fs from 'node:fs';
import path from 'node:path';
import { joinSocketRefs } from '../src/workspace-refs.mjs';

const [dir,workspaceId] = process.argv.slice(2);
if (!dir || !/^ws_[\w-]+$/.test(workspaceId)) throw Error('Expected capture directory and ws_... ID');
const read = name => fs.readFileSync(path.join(dir,name),'utf8');
const rows = name => read(name+'.ndjson').trim().split('\n').filter(Boolean).map(JSON.parse);
const meta = JSON.parse(read('capture.json'));
const refs = rows('workspace-refs'), events = rows('reference-events');
const records = rows('socket-phases'), network = rows('network-timeline');
const streams = records.filter(r=>r.kind==='request' && r.isSse && r.method==='GET');
const candidates = network.filter(r=>r.kind==='response' && r.workspaceId===workspaceId &&
  r.method==='GET' && r.route==='/workspace/:id/mobilecoder/event' && r.httpStatus===200 &&
  r.protocol==='http/1.1' && streams.some(s=>s.workspaceId===workspaceId &&
    s.segments.some(b=>b.socket===r.connectionId && b.bound<=r.timestamp && !(b.inUseEndAt<=r.timestamp))));
const frames = [];
for (const response of candidates) {
  const after = network.filter(r=>r.originKey===response.originKey && r.timestamp>response.timestamp)
    .sort((a,b)=>a.timestamp-b.timestamp);
  const next = after.find(r=>r.kind==='response');
  const end = next?.timestamp ?? after.at(-1)?.timestamp;
  if (!end) continue;
  const wall = tick => Math.round(1000*(tick-response.timestamp+response.wallTime));
  const samples = refs.filter(s=>s.selected===workspaceId && s.ms>=wall(response.timestamp) && s.ms<wall(end));
  const first = samples[0], last = samples.at(-1);
  const trace = sample => sample ? joinSocketRefs(sample,events,records,response) : null;
  const stalled = records.filter(r=>r.kind==='request' && r.workspaceId===workspaceId)
    .flatMap(r=>r.segments.filter(b=>b.stalledGroup!=null &&
      (b.bound ?? b.poolEnd ?? r.end ?? Infinity)>=response.timestamp && b.stalledGroup<end).map(b=>{
      const until = b.bound ?? b.poolEnd;
      return {route:r.route,method:r.method,source:r.source,socket:b.socket??null,
        state:b.bound!=null?'bound':r.canceledAt!=null?'cancelled-unbound':'unknown',
        sent:r.sent!=null,stallStartMs:wall(b.stalledGroup),stallEndMs:until!=null?wall(until):null,
        stallMs:until!=null?Math.round((until-b.stalledGroup)*1000):null,
        sendToEndMs:r.sent!=null&&r.end>=r.sent?Math.round((r.end-r.sent)*1e6)/1000:null};
    })).sort((a,b)=>(b.stallMs??-1)-(a.stallMs??-1));
  frames.push({connectionId:response.connectionId,from:wall(response.timestamp),to:wall(end),
    nextResponse:next?{route:next.route,method:next.method,status:next.httpStatus}:null,
    responseGapMs:next?Math.round((end-response.timestamp)*1000):null,
    requestsBeforeNextResponse:after.filter(r=>r.kind==='request' && r.timestamp<end).length,
    sampleCount:samples.length,maxSampleGapMs:samples.length?Math.max(first.ms-wall(response.timestamp),
      wall(end)-last.ms,...samples.slice(1).map((s,i)=>s.ms-samples[i].ms)):null,
    first:trace(first),last:trace(last),longestPoolWait:stalled[0]??null,
    modelReadiness:stalled.filter(s=>/\/(provider|runtime-model)$/.test(s.route))});
}
frames.sort((a,b)=>(b.responseGapMs??-1)-(a.responseGapMs??-1));
const result = {workspaceId, captureDegraded:meta.degraded,traceLoss:meta.trace.loss,
  frames,notice:'Only confirmed intervals have SOCKET_IN_USE end evidence. A response gap alone does not prove pool exhaustion.'};
const target = path.join(dir,'analysis-'+workspaceId+'.json');
fs.writeFileSync(target,JSON.stringify(result,null,2)+'\n',{mode:0o600});
console.log(target,frames.length,'intervals');
