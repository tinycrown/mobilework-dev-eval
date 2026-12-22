import {randomUUID} from 'node:crypto';
import {connectSocket,evaluate} from './lib-cdp.mjs';
import {install} from './first-send-overlay.mjs';
import {attachStages,rendererClock} from './send-stage-probe.mjs';
import {logRoot} from './worker-failure.mjs';

// Never serialize the account or log directory into the case evidence.
export const engineRoot=Symbol('first send backend log root');
const lifetimeMs=3600000;
const timeoutMs=1250;

// A separate, bounded CDP session keeps optional probes out of the driver's
// network observer and drops its logpoints even if a command times out.
export function firstSendCapture({socketUrl,targetInfo,product,row,connect=connectSocket}){
  let socket,collect,probe;
  const detach=()=>{socket?.close();socket=null};
  async function attach(signal,internal){
    const scripts=new Map();
    socket=await connect(socketUrl,(method,p)=>{
      if(method==='Debugger.scriptParsed' && p.url?.startsWith(targetInfo.origin+'/assets/') &&
          /\/assets\/app-[\w.-]+\.js$/.test(p.url))scripts.set(p.scriptId,p.hash);
    },signal);
    const opts={signal,timeoutMs};
    const route=await evaluate(socket,'location.hash.split("?")[0]',opts);
    if(route!=='#/workspace/'+encodeURIComponent(row.workspaceId)+'/session')throw Error('draft-changed');
    await socket.send('Performance.enable',{},opts);
    probe.clock=await rendererClock(socket,signal);
    if(internal){
      await socket.send('Debugger.enable',{},opts);
      if(scripts.size!==1)throw Error('entry-missing');
      const [[id,revision]]=scripts;
      collect=await attachStages(socket,id,signal,revision,{dedicatedSocket:true,timeoutMs,lifetimeMs});
      probe.source='compiled';
    }else{
      const key=JSON.stringify('__qa_'+randomUUID());
      await evaluate(socket,'('+install.toString()+')('+key+','+lifetimeMs+')',opts);
      collect=async()=>({events:await evaluate(socket,'window['+key+']()',{timeoutMs})});
      probe.source='dom';
    }
  }
  return {
    async start(local,account){
      if(probe)return;
      probe=row.first_send_probe={status:'unavailable'};
      try{
        row[engineRoot]=logRoot(product,account);
        if(targetInfo.rendererBundle==='compiled'){
          try{await attach(AbortSignal.any([local,AbortSignal.timeout(3500)]),true)}
          catch{detach();probe.fallback='markers-unavailable'}
        }
        if(!collect)await attach(AbortSignal.any([local,AbortSignal.timeout(1500)]),false);
        probe.status='attached';
      }catch{detach();probe.status='unavailable'}
    },
    async finish(){
      if(!collect)return;
      const read=collect;
      collect=null;
      try{
        const {events,hash,snapshotStatus}=await read();
        const origin=await evaluate(socket,'performance.timeOrigin',{timeoutMs});
        if(origin!==probe.clock.timeOrigin||!Array.isArray(events))throw Error('document-changed');
        probe.events=events.slice(0,120);
        probe.bundleHash=hash;
        if(snapshotStatus)probe.snapshotStatus=events.length>120?'truncated':snapshotStatus;
        probe.status=events.length>120?'truncated':'captured';
      }catch{probe.status='interrupted'}
      finally{detach()}
    }
  };
}
