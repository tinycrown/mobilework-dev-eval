import {createHash} from 'node:crypto';
import path from 'node:path';
import {cleanText,saveJson} from './storage.mjs';

function clip(value, max=32768) {
  if (typeof value !== 'string') return value;
  return cleanText(value.slice(0,max));
}

function safeInput(obj, depth=0) {
  if (typeof obj === 'string') return clip(obj,8192);
  if (obj == null || typeof obj !== 'object') return obj;
  if (depth > 4) return '[depth limited]';
  if (Array.isArray(obj)) return obj.slice(0,100).map(v=>safeInput(v,depth+1));
  return Object.fromEntries(Object.entries(obj).slice(0,100).map(([k,v]) => [k,
    /token|secret|password|authorization|cookie|^headers$|reasoning|^system$/i.test(k) ? '[REDACTED]' : safeInput(v,depth+1)]));
}

function receiptValue(value) {
  if (Array.isArray(value)) return value.map(receiptValue);
  if (typeof value === 'string') return cleanText(value);
  if (!value || typeof value !== 'object') return value;
  const entries=Object.entries(value).filter(([key])=>!(/reasoning|^system$|system_prompt|^headers$/.test(key.toLowerCase())));
  return Object.fromEntries(entries.map(([k,v])=>[k,/token|secret|authorization|password|cookie/i.test(k)?'[REDACTED]':receiptValue(v)]));
}

function receiptMessage(message) {
  const i=message.info;
  const parts=[];
  for(const p of message.parts??[]){
    if(p.synthetic||p.ignored)continue;
    if(p.type==='text')parts.push({type:p.type,id:p.id,text:cleanText(p.text??'')});
    if(p.type==='tool'){
      const s=p.state??{};
      parts.push({type:p.type,id:p.id,name:p.tool,callId:p.callID,status:s.status,time:s.time,
        input:receiptValue(s.input),output:receiptValue(s.output),error:receiptValue(s.error),
        exitCode:s.metadata?.exitCode??s.metadata?.exit??s.exitCode,childSessionId:s.metadata?.sessionId??s.metadata?.sessionID});
    }
    if(p.type==='file')parts.push({type:p.type,id:p.id,filename:p.filename,mime:p.mime});
  }
  return {id:i.id,role:i.role,parentID:i.parentID,sessionId:i.sessionID,model:i.modelID,provider:i.providerID,
    modelCallId:i.modelCallId??i.modelCallID,traceId:i.traceId,spanId:i.spanId,time:i.time,tokens:i.tokens,
    finish:i.finish,error:receiptValue(i.error),parts};
}

function capturedTools(answers, turn) {
  return answers.flatMap(({info,parts}) => (parts ?? []).filter(p=>p.type==='tool').map(p=>{
    const state=p.state ?? {}, meta=state.metadata ?? {};
    const output = typeof state.output === 'string' ? state.output : undefined;
    return {
      name:p.tool, callId:p.callID, partId:p.id, status:state.status, time:state.time,
      owner_sessionId:info.sessionID ?? turn.sessionId, owner_messageID:turn.messageID,
      assistant_message_id:info.id, input:safeInput(state.input), output:clip(output),
      output_chars:output?.length, output_truncated:output && output.length>32768 || undefined,
      error:clip(state.error,2048), exitCode:meta.exitCode ?? meta.exit ?? state.exitCode,
      childSessionId:meta.sessionId ?? meta.sessionID,
      modelCallId:info.modelCallId ?? info.modelCallID,traceId:info.traceId ?? p.traceId,spanId:p.spanId
    };
  }));
}

// Keep the most recent observed state even when the engine fails before a final UI response.
export async function observeEngine(messages, turn, save, caseDir) {
  const answers=messages.filter(m=>m.info?.role==='assistant' && m.info.parentID===turn.messageID);
  const user=messages.find(m=>m.info?.role==='user' && m.info.id===turn.messageID);
  if(!user&&!answers.length)return;
  const receipt={
    sessionId:turn.sessionId,messageID:turn.messageID,
    messages:[...(user?[user]:[]),...answers].map(receiptMessage)
  };
  const checksum=createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  if (turn.last_snapshot_sha256===checksum) return;
  turn.engine_receipt='turns/'+String(turn.index).padStart(2,'0')+'-engine.json';
  await saveJson(path.join(caseDir,turn.engine_receipt),receipt);
  Object.assign(turn,{last_snapshot_sha256:checksum,engine_observed_at:Date.now()});
  if(!answers.length){await save();return;}
  const last=answers.at(-1);
  const snapshot={
    steps:answers.map(({info})=>({id:info.id,model:info.modelID,provider:info.providerID,
      modelCallId:info.modelCallId??info.modelCallID,traceId:info.traceId,spanId:info.spanId,finish:info.finish,tokens:info.tokens,time:info.time})),
    assistant_message_id:last.info.id,
    text:clip((last.parts??[]).filter(p=>p.type==='text'&&!p.synthetic&&!p.ignored).map(p=>p.text).join('')),
    tools:capturedTools(answers,turn), engine_error:safeInput(last.info.error)
  };
  Object.assign(turn,snapshot);
  await save();
}

export function createNetworkObserver(onEvent) {
  let active=null;
  const requests=new Map();
  function observe(method,p){
    // The collector extracts only allowed route/frame identifiers; it does not serialize raw CDP payloads.
    onEvent(method,p);
    if (!active) return;
    if (method==='Network.requestWillBeSent') {
      let url; try{url=new URL(p.request.url);}catch{return;}
      const workspace=/^\/workspace\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1];
      if(url.origin!==active.origin || !active.workspaceIds.includes(workspace)) return;
      const headers=Object.fromEntries(Object.entries(p.request.headers??{}).map(([k,v])=>[k.toLowerCase(),v]));
      const row={request_id:p.requestId, method:p.request.method, path:url.pathname, workspaceId:workspace,
        sessionId:/\/(ses_[\w-]+)(?:\/|$)/.exec(url.pathname)?.[1],started_at:p.wallTime*1000,
        operationId:headers['x-mw-operation-id']??null, productRequestId:headers['x-request-id']??null,traceparent:headers.traceparent};
      if(p.request.method==='POST' && /\/(message|prompt_async|reply)$/.test(url.pathname)){
        try{
          const body=JSON.parse(p.request.postData);
          if(typeof body.messageID==='string')row.messageID=body.messageID;
          if(url.pathname.includes('/permission/') && ['once','reject','always'].includes(body.reply))row.permission_reply=body.reply;
        }catch{}
      }
      requests.set(p.requestId,row);active.rows.push(row);
    }else{
      const row=requests.get(p.requestId); if(!row)return;
      if(method==='Network.responseReceived')row.http_status=p.response.status;
      if(method==='Network.loadingFailed')row.error=clip(p.errorText,200);
      if(method==='Network.loadingFinished'||method==='Network.loadingFailed'){
        row.finished_at=Date.now();row.transferred_bytes=p.encodedDataLength;requests.delete(p.requestId);
      }
    }
  }
  return {observe,scope(origin,workspaceIds,rows){active={origin,workspaceIds,rows};requests.clear();},reset(){active=null;requests.clear();}};
}
