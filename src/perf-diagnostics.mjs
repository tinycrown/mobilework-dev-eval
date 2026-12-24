// Shared by live desktop campaigns, the separate stress runner and offline replay.
const round=x=>Number(x.toFixed(3));
const finite=Number.isFinite;
const max=values=>values.filter(finite).reduce((a,n)=>a===null?n:Math.max(a,n),null);
function metric(id,label,values){
  const v=values.filter(finite).sort((a,b)=>a-b),n=v.length;
  return {id,label,count:n,medianMs:n?round((v[Math.floor((n-1)/2)]+v[Math.floor(n/2)])/2):null,
    maxMs:max(v)};
}
const stepNames=['准备工作区','创建会话','初始化','提交与补拉','收尾'];
const steps=stepNames.map((_,i)=>'step'+(i+1));
export function summarizeSends(samples,prefix='desktop'){
  const valid=samples.filter(s=>s.metrics?.status==='observed');
  const withoutOperationId=valid.filter(s=>!s.metrics.operationId).length;
  const phases=valid.filter(s=>steps.every(k=>finite(s.intervals?.[k]?.ms)));
  const measured=samples.filter(s=>finite(s.engine?.instances));
  const duplicates=measured.filter(s=>s.engine.instances>1);
  const mixed=duplicates.filter(s=>s.engine.dualSpelling);
  const series=[];
  const add=(key,label,fn)=>series.push(metric(prefix+'.'+key,label,valid.map(fn)));
  add('accepted','点击至 204',s=>s.metrics.clickTo204Ms);
  add('closed','点击至进度消失',s=>s.metrics.clickToDismissMs);
  add('after204','204 至进度消失',s=>s.metrics.acceptedToDismissMs);
  steps.forEach((k,i)=>add(k,(i+1)+' '+stepNames[i],s=>s.intervals?.[k]?.ms));
  add('snapshot','首次快照等待',s=>s.intervals?.snapshotBegin?.ms);
  add('models','模型目录就绪等待',s=>s.intervals?.modelsBegin?.ms);
  const keyRequests=s=>(s.currentWorkspace??s.requests??[]).filter(q=>/\/(session|snapshot|agent|provider|prompt_async)$/.test(q.route));
  add('toSend','每轮关键请求最长发送前等待',s=>max(keyRequests(s).map(q=>q.toSendMs)));
  add('server','每轮关键请求最长服务处理',s=>max(keyRequests(s).map(q=>q.serverMs)));
  const pools=s=>s.captureLoss?[]:keyRequests(s).flatMap(q=>[...(q.pools??[]),...(q.preflight?.pools??[])]);
  if(prefix!=='desktop')add('pool','每轮关键请求最长连接等待',s=>max(pools(s).map(p=>p.waitMs)));
  const occupied=valid.filter(s=>pools(s).some(p=>p.waitMs>=100&&p.occupation?.some(o=>
    o.observed===6&&o.confidence==='complete'&&o.ambiguous===0&&o.unknown===0&&o.sse>0)));
  const slowSnapshot=valid.filter(s=>s.metrics.acceptedToDismissMs>=1000&&s.intervals?.snapshotBegin?.ms>=1000);
  const findings=[];
  if(duplicates.length)findings.push('同目录多次创建实例 '+duplicates.length+'/'+measured.length+' 轮，其中混用路径分隔符 '+mixed.length+' 轮。');
  if(occupied.length)findings.push(occupied.length+' 轮关键请求等待连接期间观测到 6 条占用连接，包含 SSE。仅代表取样时刻。');
  if(slowSnapshot.length)findings.push(slowSnapshot.length+' 轮受理后进度仍显示至少 1 秒，且快照等待至少 1 秒。');
  if(withoutOperationId)findings.push(withoutOperationId+' 轮能按请求编号恢复计时，缺少 operationId，严格回执仍按原标准检查。');
  if(samples.length!==phases.length)findings.push('内部五步覆盖 '+phases.length+'/'+samples.length+'。仅有界面事件时不推算缺失步骤。');
  return {prefix,total:samples.length,observed:valid.length,phases:phases.length,
    engineMeasured:measured.length,duplicates:duplicates.length,mixed:mixed.length,findings,series};
}

export function summarizeBoot(boot){
  const series=[],findings=[];
  for(const n of [1,2,3,4]){
    const rows=boot.stats.filter(x=>x.group===n&&x.ok);
    for(const [field,label] of [['cold','冷解压'],['warm','热复用'],['pytask','Python 解压']]){
      if(n===1&&field==='pytask')continue;
      series.push(metric('boot.c'+n+'.'+field,'并发 '+n+' '+label,rows.map(x=>x[field])));
    }
  }
  const parallel=boot.stats.filter(x=>x.ok&&x.group>1&&finite(x.pytask)&&finite(x.otherMax));
  if(parallel.length)findings.push('Python 耗时最长的并行轮次 '+parallel.filter(x=>x.pytask>=x.otherMax).length+'/'+parallel.length+'。');
  for(const [k,label] of [['missing','仅移除 Python 标记'],['restored','恢复后复用']])
    series.push(metric('boot.'+k,label,boot.markers.filter(x=>x.allValid).map(x=>x[k])));
  for(const [k,label] of [['test','解码校验'],['extract','完整解压'],['empty','创建空文件'],['single','单文件写入'],['split','分散写入']])
    series.push(metric('boot.'+k,label,boot.files.samples.filter(x=>x.mode===k).map(x=>x.ms)));
  const value=k=>series.find(x=>x.id==='boot.'+k).medianMs;
  if(value('single')>0&&value('split')>0)findings.push('相同内容分散写入耗时为单文件的 '+(value('split')/value('single')).toFixed(1)+' 倍。各组独立测量，耗时不能相加。');
  const onlyPython=boot.markers.filter(x=>x.allValid&&x.extracted?.length===1&&x.extracted[0]==='python').length;
  findings.push('临时移除 python.done 后仅重解 Python 的轮次 '+onlyPython+'/'+boot.markers.length+'。不能据此推定日常启动丢失标记。');
  return {prefix:'boot',series,findings};
}

export function summarizePaths(samples){
  const series=[],findings=[];
  for(const mode of ['mixed','native','forward']){
    const rows=samples.filter(x=>!x.warmup&&x.mode===mode);
    series.push(metric('paths.'+mode,mode+' 创建会话',rows.map(x=>x.post.ms)));
    findings.push(mode+' 多次初始化 '+rows.filter(x=>x.instances.length>1).length+'/'+rows.length+' 轮。');
  }
  return {prefix:'paths',series,findings};
}

// Diagnostic regressions never alter business scores. Do not compare different
// observation sets or report improvements for a failed or interrupted batch.
export function compareDiagnostics(current,previous,{reasons=[],percent=20,absoluteMs=100}={}){
  const alerts=[],deltas=[];
  const old=new Map((previous?.groups??[]).map(g=>[g.prefix,g]));
  for(const group of current.groups){
    const before=old.get(group.prefix);
    if(!before)continue;
    const signature=data=>data.samples?.map(x=>[x.caseId,x.status,x.source,x.engine?.instances!=null].join('-')).sort().join();
    const differentSamples=group.prefix==='desktop'&&signature(previous)!==signature(current);
    if(group.engineMeasured>0&&group.engineMeasured===before.engineMeasured&&group.duplicates>before.duplicates&&!reasons.length&&!differentSamples)
      alerts.push(group.prefix+' 重复初始化轮数从 '+before.duplicates+' 增至 '+group.duplicates);
    for(const item of group.series){
      const prev=before.series.find(x=>x.id===item.id);
      if(!prev||!finite(prev.medianMs)||!finite(item.medianMs))continue;
      const reason=reasons.length?'运行条件不一致':item.count!==prev.count?'样本数不同':
        differentSamples?'采集范围不同':null;
      const deltaMs=reason?null:round(item.medianMs-prev.medianMs);
      const deltaPct=!reason&&prev.medianMs>0?round(100*deltaMs/prev.medianMs):null;
      deltas.push({id:item.id,beforeMs:prev.medianMs,deltaMs,deltaPct,reason});
      if(!reason&&item.count>=3&&deltaMs>=absoluteMs&&deltaMs>0&&deltaPct!==null&&deltaPct>=percent)
        alerts.push(group.prefix+' '+item.label+' 中位数增加 '+deltaMs+' ms（+'+deltaPct+'%）');
    }
  }
  return {reasons,percent,absoluteMs,deltas,alerts};
}

export function compactDiagnostics(d){
  if(!d)return undefined;
  return {alerts:d.comparison?.alerts?.length??0,groups:d.groups.map(({prefix,total,observed,phases,engineMeasured,duplicates,series})=>
    ({prefix,total,observed,phases,engineMeasured,duplicates,medianMs:Object.fromEntries(series.map(x=>[x.id,x.medianMs]))}))};
}

export function renderDiagnostics(d){
  if(!d)return [];
  const lines=['','## 首发与组件准备性能',''];
  const cmp=d.comparison;
  if(cmp){
    lines.push('基线 '+cmp.baselineRunId+'。相同条件下至少 3 个有效样本，中位耗时同时增加 '+cmp.percent+'% 和 '+cmp.absoluteMs+' ms 时告警。','');
    if(cmp.reasons.length)lines.push('⚠️ 不可直接比较 · '+cmp.reasons.join('、'),'');
    for(const a of cmp.alerts)lines.push('- **退化告警** '+a);
    if(!cmp.deltas.length)lines.push('未找到可对照的性能样本。');
  }
  if(d.startup){
    const s=d.startup;
    lines.push('本次桌面进程的启动记录 · '+s.status+'，组件准备 '+(s.readyMs??'—')+' ms，解压 '+(s.extracted?.join('、')||'—')+'，复用 '+(s.reused?.join('、')||'—')+'。空组件列表不能当作热复用。','');
  }
  const deltas=new Map(cmp?.deltas.map(x=>[x.id,x]));
  for(const g of d.groups){
    lines.push('','### '+({desktop:'常规桌面首发',paths:'独立 Coder 路径对照',boot:'组件解压与复用'}[g.prefix]??('历史 QA 工作区 '+g.prefix.slice(1)+' 个')),'');
    if(g.total!=null)lines.push('首发观测 '+g.observed+'/'+g.total+'，内部五步 '+g.phases+'/'+g.total+'，可核对实例 '+g.engineMeasured+' 轮，重复创建 '+(g.engineMeasured?g.duplicates:'—')+' 轮。','');
    for(const msg of g.findings)lines.push('- '+msg);
    lines.push('','| 指标（ms） | 样本 | 中位 | 最大 | 基线中位 | 变化 |','|---|---:|---:|---:|---:|---:|');
    for(const item of g.series){
      const diff=deltas.get(item.id);
      const change=diff?.reason??(diff?.deltaMs==null?'—':(diff.deltaMs>0?'+':'')+diff.deltaMs);
      lines.push('| '+[item.label,item.count,item.medianMs??'—',item.maxMs??'—',diff?.beforeMs??'—',change].join(' | ')+' |');
    }
  }
  if(d.samples?.length){
    lines.push('','发送前等待包括预检等环节。仅专项 NetLog 提供精确连接池等待。缺失的服务计时与内部步骤显示为 —。','',
      '| 用例 | 观测 | 步骤 1 / 2 / 3 / 4 / 5（ms） | 点击至 204 | 204 至关闭 | 实例数 |','|---|---|---|---:|---:|---:|');
    for(const s of d.samples)lines.push('| '+[s.caseId,s.status,steps.map(k=>s.intervals?.[k]?.ms??'—').join(' / '),
      s.metrics?.clickTo204Ms??'—',s.metrics?.acceptedToDismissMs??'—',s.engine?.instances??'—'].join(' | ')+' |');
  }
  return lines;
}
