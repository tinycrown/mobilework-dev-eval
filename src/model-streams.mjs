import path from 'node:path';
import {recentLogs} from './worker-failure.mjs';
import {readLines} from './worker-perf.mjs';

const key=(session,user)=>JSON.stringify([session,user]);
const duration=v=>Number.isFinite(v)&&v>=0?v:null;
const delta=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)?duration(b-a):null;
const unique=arr=>arr?.length===1?arr[0]:null;

// Project each worker record immediately. Never retain raw prompts, tool arguments or auth data.
export function streamIndex(rows) {
  const turns=new Map(),byStep=new Map();
  for(const row of rows)for(const t of row.turns??[]){
    if(!t.sessionId||!t.messageID||!t.steps?.length||!Number.isFinite(t.submitted_at))continue;
    const id=key(t.sessionId,t.messageID);
    const item={caseId:row.case_id,t,requests:new Map(),parts:new Map()};
    turns.set(id,turns.has(id)?null:item);
    for(const s of t.steps)if(s.id)byStep.set(s.id,byStep.has(s.id)?null:item);
  }
  function ingest(e){
    const a=e.attributes??{},at=Date.parse(e.timestamp);
    if(!Number.isFinite(at))return;
    if(e.message==='part.updated raw event'&&['reasoning','text'].includes(a.type)){
      const owner=byStep.get(a.messageID);
      if(!owner||a.sessionID&&a.sessionID!==owner.t.sessionId)return;
      const parts=owner.parts.get(a.messageID)??{};
      parts[a.type]=Math.min(parts[a.type]??Infinity,at);
      owner.parts.set(a.messageID,parts);
      return;
    }
    if(e.service!=='llm'||!['stream','stream first chunk','stream completed'].includes(e.message)||
      typeof a.requestID!=='string'||!/^[\w.-]{1,160}$/.test(a.requestID))return;
    const owner=turns.get(key(a.sessionID,a.messageID));
    if(!owner||at<owner.t.submitted_at||at>owner.t.ended_at)return;
    const req=owner.requests.get(a.requestID)??{};
    (req[e.message]??=[]).push({at,duration:duration(a.duration),tokens:duration(a.outputTokens),agent:a.agent,model:a.modelID});
    owner.requests.set(a.requestID,req);
  }
  function finish(){
    const samples=[];
    let expectedSteps=0;
    for(const entry of turns.values()){
      if(!entry)continue;
      const {caseId,t,requests,parts}=entry;
      expectedSteps+=t.steps.length;
      for(const [requestId,events] of requests){
        const start=unique(events.stream),end=unique(events['stream completed']),chunk=unique(events['stream first chunk']);
        if(!start||start.agent!=='build')continue;
        const step=unique(t.steps.filter(s=>s.time?.created-5<=start.at&&s.time?.completed+5>=start.at));
        if(!step?.id||start.model&&step.model&&start.model!==step.model)continue;
        const complete=end&&end.at>=start.at&&end.at<=step.time.completed+5;
        const first=chunk&&chunk.at>=start.at&&(!complete||chunk.at<=end.at)?chunk.duration:null;
        const elapsed=complete?end.duration:null;
        const p=parts.get(step.id);
        const offset=at=>complete&&at<=end.at+5?delta(start.at,at):null;
        const textMs=offset(p?.text),reasoningMs=offset(p?.reasoning);
        const toolTimes=(t.tools??[]).filter(x=>x.assistant_message_id===step.id&&Number.isFinite(x.time?.start)&&
          !String(x.callId??'').startsWith('call_mobilework_result_')).map(x=>x.time.start);
        const toolAt=toolTimes.length?Math.min(...toolTimes):null;
        const toolGap=complete&&toolAt!==null?toolAt-end.at:null;
        const firstPartMs=[textMs,reasoningMs].filter(Number.isFinite).sort((a,b)=>a-b)[0]??null;
        samples.push({caseId,turn:t.index,assistantId:step.id,requestId,model:start.model??step.model??null,
          startedAt:start.at,firstChunkMs:first,firstPartMs,firstTextMs:textMs,firstReasoningMs:reasoningMs,
          streamMs:elapsed,outputTokens:complete?end.tokens:null,
          toolStartOffsetMs:toolGap,toolWaitMs:toolGap===null?null:Math.max(0,toolGap)});
      }
    }
    samples.sort((a,b)=>a.startedAt-b.startedAt);
    const matched=new Set(samples.filter(s=>s.streamMs!==null&&s.firstChunkMs!==null).map(s=>s.assistantId)).size;
    return {status:!matched?'unobserved':matched===expectedSteps?'complete':'partial',matched,expectedSteps,samples};
  }
  return {ingest,finish};
}

export async function collectModelStreams(rows,root,since,signal) {
  if(!root)return {status:'no-binding',samples:[]};
  const index=streamIndex(rows);
  const files=await recentLogs(path.join(root,'development','cli','sdk'),'worker',since,signal);
  for(const {file} of files){
    signal.throwIfAborted();
    await readLines(file,signal,index.ingest);
  }
  return index.finish();
}

export function summarizeModels(samples) {
  const summary=[];
  for(const [model,items] of Map.groupBy(samples,x=>x.model)){
    const stats=field=>{
      const values=items.map(x=>x[field]).filter(Number.isFinite).sort((a,b)=>a-b),n=values.length;
      return {n,p50:n?(values[(n-1)>>1]+values[n>>1])/2:null,p95:values[Math.ceil(n*.95)-1]??null};
    };
    const timed=items.filter(s=>Number.isFinite(s.outputTokens)&&Number.isFinite(s.firstChunkMs)&&s.streamMs>s.firstChunkMs);
    const sum=f=>timed.reduce((n,s)=>n+f(s),0);
    summary.push({model,requests:items.length,firstChunkMs:stats('firstChunkMs'),firstPartMs:stats('firstPartMs'),
      firstTextMs:stats('firstTextMs'),firstReasoningMs:stats('firstReasoningMs'),toolWaitMs:stats('toolWaitMs'),
      rateSamples:timed.length,approxTokensPerSecond:timed.length?Math.round(10000*sum(s=>s.outputTokens)/sum(s=>s.streamMs-s.firstChunkMs))/10:null});
  }
  return summary;
}
