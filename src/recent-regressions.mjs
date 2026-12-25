// Diagnostic gates are independent of task/business/strict outcomes. No default latency SLA.
const fields={
  'MW-31':['createBodyToStep3Ms'],
  'MW-32':['askedToRendererMs','rendererToPostMs','postToWorkerAckMs'],
  'MW-33':['remaining','rebuilt'],
  'MW-34':['upstreamCalls','upstreamBytes'],
  'MW-35':['acceptedToStep5Ms','snapshotMs'],
  'MW-36':['fragments','ipcBytes','toolStartMs','nextRequestMs'],
  'MW-37':['branch','head','identity','windowMs'],
  'MW-38':['inputParts','coderChars','sdkChars','coderParseMs','sdkParseMs'],
  'MW-39':['stopToDomMs','domToConfirmationMs']
};
const valid=Number.isFinite;
const sum=(...v)=>v.every(valid)?v.reduce((a,b)=>a+b,0):null;
const diff=(a,b)=>valid(a)&&valid(b)&&b>=a?+(b-a).toFixed(3):null;
const single=items=>items.length===1?items[0]:null;
const scalar=v=>valid(v)?+v.toFixed(3):null;

export function recentRegressions(){
  const samples=Object.fromEntries(Object.keys(fields).map(id=>[id,[]]));
  function add(id,source,metrics){
    const complete=fields[id].every(k=>valid(metrics[k])&&(k==='stopToDomMs'||metrics[k]>=0));
    samples[id].push({source,complete,metrics:Object.fromEntries(Object.entries(metrics).map(([k,v])=>[k,scalar(v)]))});
  }
  function send(b,source){
    if(!Array.isArray(b.steps))return;
    const stage=tag=>single(b.steps.filter(s=>s.tag===tag))?.sinceSend;
    const step3=stage('s3'),step5=stage('s5');
    add('MW-31',source,{createBodyToStep3Ms:diff(b.net?.finished,step3)});
    for(const p of b.permission??[]){
      add('MW-32',source,{askedToRendererMs:p.toRendererMs,mirrorToRendererMs:p.mirrorToRendererMs,
        rendererToPostMs:sum(p.rendererToPlanMs,p.budgetToReplyMs,p.replyToHttpMs),postToWorkerAckMs:p.httpToWorkerMs});
    }
    const accepted=stage('accept');
    const first=single(b.steps.filter(s=>s.tag==='snapshot'&&s.sinceSend>=accepted&&s.sinceSend<=step5));
    add('MW-35',source,{acceptedToStep5Ms:diff(accepted,step5),snapshotMs:diff(first?.sinceSend,stage('snapshotDone'))});
  }
  function run(r,source){
    for(const item of r.diagnostics?.samples??[]){
      const d=item.diagnostics;
      if(!d)continue;
      const ref=source+'/'+item.caseId;
      add('MW-31',ref,{createBodyToStep3Ms:d.createBodyToStep3Ms});
      add('MW-35',ref,{acceptedToStep5Ms:d.acceptedToStep5Ms,snapshotMs:d.snapshotMs});
      // CDP records downstream wire sizes only. It cannot count upstream fetches.
      if(d.providers?.length){
        const list=view=>d.providers.filter(x=>x.view===view&&x.status===200);
        add('MW-34',ref,{connectedBytes:single(list('connected'))?.encodedBytes,fullBytes:single(list('full'))?.encodedBytes});
      }
    }
    for(const t of r.desktopDiagnostics?.turns??[]){
      const m=t.readback;
      if(m)add('MW-39',source+'/'+t.caseId+'/'+t.turn,{stopToDomMs:m.stopToDomMs,domToVisibleMs:m.domToVisibleMs,
        domToConfirmationMs:m.domToConfirmationMs,slowReads:m.slowReads,hardTimeouts:m.hardTimeouts});
    }
  }
  function readback(q,source){
    if(!q.session||!q.user||!q.assistant||!q.requestId||!q.stats)return;
    const before=q.stats.before,after=q.stats.after;
    const dropped=q.probes?.filter(p=>p.match==='matched'&&p.accepted===false).length;
    add('MW-39',source,{stopToDomMs:before?.intervalMs,domToConfirmationMs:after?.intervalMs,
      beforeLongTasksMs:before?.longTasksMs,afterLongTasksMs:after?.longTasksMs,discardedMatches:dropped});
  }
  function lifecycle(rows,source){
    const stage=name=>single(rows.filter(s=>s.phase===name));
    const before=stage('before-delete'),after=stage('after-delete'),disposed=stage('half-task-disposed'),last=stage('after-real-period');
    if(!before||!(before.visible>0)||after?.visible!==0||after.leases!==0||last?.visible!==0||last.leases!==0)return;
    const windowMs=diff(after.t,last.t);
    add('MW-33',source,{remaining:after.coordinator,cache:after.cache,afterSweep:stage('virtual-60min-explicit-sweep')?.cache,
      rebuilt:diff(disposed?.cache,last.cache)});
    if(windowMs>0)add('MW-37',source,{windowMs,branch:diff(after.branch,last.branch),head:diff(after.head,last.head),
      identity:diff(after.identity,last.identity),dispatch:diff(after.dispatch,last.dispatch)});
  }
  function provider(rows,source){
    for(const a of rows.filter(x=>/^slice-\d+$/.test(x.label))){
      const b=single(rows.filter(x=>x.label===a.label.replace('slice-','full-')));
      if(!b||rows.filter(x=>x.label===a.label).length!==1)continue;
      add('MW-34',source+'/'+a.label,{upstreamCalls:sum(a.upstreamCalls,b.upstreamCalls),
        upstreamBytes:sum(a.providerBytes,b.providerBytes),connectedBytes:a.responseBytes,fullBytes:b.responseBytes});
    }
  }
  function tools(rows,source){
    for(const r of rows){
      const m=/^(ipc|burst|tool)\/normal\/(\d+)\/(\d+)\/(\d+)$/.exec(r.label);
      if(!m)continue;
      const ref=source+'/'+r.label;
      if(m[1]==='tool')add('MW-38',ref,{argumentBytes:+m[3],chunkBytes:+m[4],inputParts:r.inputParts,
        coderChars:r.chars,sdkChars:r.sdkChars,coderParseMs:r.parse,sdkParseMs:r.sdkParse});
      else add('MW-36',ref,{fragments:+m[2],updates:r.updates,ipcBytes:r.ipcB,toolStartMs:r.execute,nextRequestMs:r.next});
    }
  }
  function report(limits={}){
    for(const [id,budget] of Object.entries(limits)){
      if(!fields[id]||!budget||!Object.keys(budget).length||
          Object.entries(budget).some(([k,v])=>!fields[id].includes(k)||!valid(v)||v<0))
        throw Error('无效的专项阈值 '+id);
    }
    return Object.entries(samples).map(([id,items])=>{
      const complete=items.filter(v=>v.complete);
      const failures=complete.flatMap(({source,metrics})=>Object.entries(limits[id]??{}).filter(([k,v])=>metrics[k]>v)
        .map(([field,limit])=>({source,field,limit,actual:metrics[field]})));
      const status=failures.length?'exceeded':!complete.length?'insufficient':!limits[id]?'observed':
        complete.length!==items.length?'partial':'within-budget';
      return {id,status,complete:complete.length,failures,samples:items};
    });
  }
  return {send,run,readback,lifecycle,provider,tools,report};
}
