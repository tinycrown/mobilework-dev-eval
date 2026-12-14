import {createHash,randomUUID} from 'node:crypto';
import {evaluate} from './lib-cdp.mjs';
import {install} from './first-send-overlay.mjs';

// Non-pausing CDP logpoints on the renderer script already loaded by the QA process.
// Never rewrite the bundle, substitute a module or replace an application method.
export function stagePositions(source){
  // Limit pattern matching to small spans next to fixed literals. A minified
  // bundle can include megabytes of inline assets that resemble identifiers.
  const positions=[];
  const lines=[0];
  for(const e of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g))lines.push(e.index+e[0].length);
  function locate(needle,left,right,re){
    const hits=new Map();
    for(let at=source.indexOf(needle);at>=0;at=source.indexOf(needle,at+needle.length)){
      const start=Math.max(0,at-left);
      const part=source.slice(start,at+needle.length+right);
      for(const h of part.matchAll(re)){
        const index=start+h.index;
        if(index<=at&&index+h[0].length>=at+needle.length&&(!start||h.index>0||left===0))hits.set(index,{index,text:h[0]});
      }
    }
    return [...hits.values()];
  }
  function add(hits,phase,offset=()=>0){
    if(hits.length!==1)throw Error('Ambiguous renderer marker '+phase+' x'+hits.length);
    const idx=hits[0].index+offset(hits[0].text);
    let lineNumber=0;
    while(lines[lineNumber+1]<=idx)lineNumber++;
    positions.push({phase,lineNumber,columnNumber:idx-lines[lineNumber]});
  }
  for(const [i,name] of ['preparing-workspace','creating-session','initializing-session','sending-message'].entries()){
    const re=new RegExp('[\\w$]+\\.onPhase\\(["\\x27]'+name+'["\\x27]\\)','g');
    add(locate(name,120,5,re),'step'+(i+1));
  }
  const snapshots=locate('firstSend:!0,',0,360,/firstSend:!0,.{0,230}?\bfinally\{await [^{}]{1,65}?,[\w$]+\(\)\}/g);
  add(snapshots,'snapshotBegin',s=>s.lastIndexOf('await ')+6);
  add(snapshots,'snapshotEnd',s=>s.lastIndexOf(',')+1);
  const last='phase:"finalizing-session"';
  add(locate(last,190,10,/[\w$]+\([\w$]+=>[\w$]+&&\{\.\.\.[\w$]+,phase:"finalizing-session"\}/g),'step5');
  add(locate(last,0,220,/phase:"finalizing-session".{1,135}?,[\w$]+\(null\),/g),'clear',s=>s.lastIndexOf(',',s.length-2)+1);
  if(source.includes('sendNewTaskDraft:async')){
    const quota=locate('"new-task",{providerId:',115,260,/await [\w$]+\([\w$]+\("new-task",\{providerId:.{1,140}?"token-quota-blocked"\);const [\w$]+=/g);
    if(quota.length===1){
      add(quota,'balanceBegin',()=>6);
      add(quota,'balanceEnd',s=>s.length);
    }
    const preset=locate('.session:null,',0,160,/\.session:null,[\w$]+=await [\w$]+\([\w$]+\([\w$]+\),[\w$]+\);if\([\w$]+\([\w$]+\.getState\(\),/g);
    if(preset.length===1){
      add(preset,'presetBegin',s=>s.indexOf('await ')+6);
      add(preset,'presetEnd',s=>s.indexOf(';if(')+4);
    }
    const models=locate('.readWorkspaceModels(',340,285,/setFirstSendOverlay:[\w$]+\}=[\w$]+,[\w$]+=await .{1,205}?\.readWorkspaceModels\(.{1,230}?;if\([\w$]+\.kind==="aborted"\)/g);
    if(models.length===1){
      add(models,'modelsBegin',s=>s.indexOf('await ')+6);
      add(models,'modelsEnd',s=>s.lastIndexOf(';if(')+4);
    }
    const agent=locate('reloadEngine:async',160,5,/return [\w$]+\|\|await [\w$]+\([\w$]+\(\{client:[\w$]+,agentId:[\w$]+,reloadEngine:async/g);
    if(agent.length===1)add(agent,'agentBegin',s=>s.indexOf('await ')+6);
  }
  return positions;
}
export function intervals(events){
  const order=['step1','step2','step3','step4','step5','clear'];
  const all=events.filter(e=>e.kind==='phase');
  const find=phase=>{const hits=all.filter(e=>e.phase===phase);return hits.length===1?hits[0].at:null};
  const result={};
  for(const [a,b] of [...order.slice(1).map((b,i)=>[order[i],b]),['snapshotBegin','snapshotEnd'],
      ['balanceBegin','balanceEnd'],['presetBegin','presetEnd'],['modelsBegin','modelsEnd'],['agentBegin','step2']]){
    const start=find(a),end=find(b);
    result[a]=Number.isFinite(start)&&Number.isFinite(end)&&end>=start?
      {start,end,ms:+(end-start).toFixed(3)}:null;
  }
  return result;
}
// The renderer timeOrigin is fixed at navigation. The machine wall clock can drift
// or step during a long-lived QA process. Anchor each sample to its own POST.
export function calibratedPhases(stages,request,clock){
  if(!Number.isFinite(clock?.timeOrigin)||!Number.isFinite(clock?.navigationStart)||
     !Number.isFinite(request?.wallTime)||!Number.isFinite(request?.timestamp))throw Error('Missing CDP time anchor');
  const epoch=clock.timeOrigin-clock.navigationStart*1000;
  const correctionMs=Number(((request.wallTime-request.timestamp)*1000-epoch).toFixed(3));
  const events=stages.events.map(e=>({...e,at:e.at+correctionMs}));
  return {...stages,clock,correctionMs,events,intervals:intervals(events)};
}
export async function rendererClock(client,signal){
  const timeOrigin=await evaluate(client,'performance.timeOrigin',{signal,timeoutMs:5000});
  const {metrics}=await client.send('Performance.getMetrics',{},{signal,timeoutMs:5000});
  const navigationStart=metrics.find(m=>m.name==='NavigationStart')?.value;
  if(!(navigationStart>0&&timeOrigin>0))throw Error('Missing NavigationStart');
  return {timeOrigin,navigationStart};
}
const markerCache=new WeakMap();
let lastBundle;
export async function attachStages(client,scriptId,signal,revision,options={}){
  const read=(method,params={})=>client.send(method,params,{signal,timeoutMs:options.timeoutMs??15000});
  const start=performance.now();
  let markers=markerCache.get(client);
  const reused=Boolean(revision&&markers&&markers.revision===revision&&markers.scriptId===scriptId);
  const cached=!reused&&Boolean(revision&&lastBundle?.revision===revision);
  if(cached){
    markers={...lastBundle,scriptId};
    markerCache.set(client,markers);
  }else if(!reused){
    const {scriptSource}=await read('Debugger.getScriptSource',{scriptId});
    markers={scriptId,revision,hash:createHash('sha256').update(scriptSource).digest('hex'),targets:stagePositions(scriptSource)};
    markerCache.set(client,markers);
    if(revision)lastBundle=markers;
  }
  const {hash,targets}=markers, key='__qa_'+randomUUID(),bound=[];
  const lookupMs=Number((performance.now()-start).toFixed(2));
  const cancel=async()=>{
    if(options.dedicatedSocket)return; // CDP removes session-local breakpoints on detach.
    for(const pos of bound)await client.send('Debugger.removeBreakpoint',{breakpointId:pos.breakpointId},{timeoutMs:2500}).catch(()=>{});
  };
  try{
    for(const {phase,lineNumber,columnNumber} of targets){
      const location={scriptId,lineNumber,columnNumber};
      const {locations}=await read('Debugger.getPossibleBreakpoints',{start:location,end:{...location,columnNumber:columnNumber+48}});
      const choice=locations.find(p=>p.columnNumber>=columnNumber&&p.lineNumber===lineNumber);
      if(!choice||choice.columnNumber-columnNumber>24){
        if(/^(models|balance|agent|preset)/.test(phase))continue;
        throw Error('No precise position for '+phase);
      }
      const condition='(globalThis['+JSON.stringify(key)+']?.mark('+JSON.stringify(phase)+'),false)';
      const result=await read('Debugger.setBreakpoint',{location:{...location,columnNumber:choice.columnNumber},condition});
      bound.push({phase,...result,offset:result.actualLocation.columnNumber-columnNumber});
      if(result.actualLocation.lineNumber!==lineNumber||Math.abs(bound.at(-1).offset)>24)throw Error('Marker moved: '+phase);
    }
    if(!(await evaluate(client,'('+install.toString()+')('+JSON.stringify(key)+','+JSON.stringify(options.lifetimeMs??null)+')',{signal,timeoutMs:options.timeoutMs??5000})))throw Error('Overlay unavailable');
    return async()=>{
      try{
        const events=await evaluate(client,'window['+JSON.stringify(key)+']()',{signal:AbortSignal.timeout(10000),timeoutMs:options.timeoutMs??9000});
        return {hash,lookupMs,reused:reused||cached,locations:bound.map(({phase,actualLocation,offset})=>({phase,...actualLocation,offset})),events,intervals:intervals(events)};
      }finally{await cancel()}
    };
  }catch(e){await cancel();throw e}
}
