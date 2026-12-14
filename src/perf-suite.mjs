import {summarizeBoot,summarizePaths,summarizeSends,renderDiagnostics} from './perf-diagnostics.mjs';

export const tiers=[0,10,30,60];
export function suitePlan(scope,repeat=5,rounds=3){
  if(!['all','send','boot'].includes(scope))throw Error('专项范围无效');
  if(!Number.isInteger(repeat)||repeat<1||repeat>5)throw Error('--repeats 范围为 1～5');
  if(!Number.isInteger(rounds)||rounds<1||rounds>10)throw Error('--boot-rounds 范围为 1～10');
  const send=scope!=='boot',boot=scope!=='send';
  return {scope,selected:[...(send?['SEND-01','SEND-02']:[]),...(boot?['BOOT-01','BOOT-02']:[])],
    send,boot,repeat:send?repeat:0,rounds:boot?rounds:0,requests:send?tiers.length*repeat:0};
}
const ms=x=>Number.isFinite(x)&&x>=0;
const requireData=(condition,why)=>{if(!condition)throw Error(why)};

export function sendResults(samples,engine,paths,repeat){
  requireData(Array.isArray(samples)&&samples.length===4*repeat,'首发轮数不完整');
  const groups=[],tags=new Set(),sessions=new Set(),ops=new Set();
  const paired=new Map();
  for(const e of engine){
    requireData(!paired.has(e.tag),'实例记录重复');
    paired.set(e.tag,e);
  }
  for(const s of samples){
    const m=s.metrics,e=paired.get(s.tag);
    requireData(tiers.includes(s.history)&&!tags.has(s.tag)&&
      Array.from({length:repeat},(_,i)=>'n'+s.history+'-'+(i+1)).includes(s.tag),'档位或样本编号错误');
    requireData(m?.status==='observed'&&m.sessionId&&m.operationId&&m.messageID&&
      !sessions.has(m.sessionId)&&!ops.has(m.operationId)&&ms(m.clickTo204Ms)&&ms(m.clickToDismissMs),
      '缺少有效首发或回执重复 '+s.tag);
    requireData(s.terminal?.replies?.length>0&&s.terminal.replies.every(r=>r.error||r.finish&&!['tool-calls','unknown'].includes(r.finish)),
      '引擎终态未确认 '+s.tag);
    requireData(e?.session===m.sessionId&&e.status==='matched'&&Number.isSafeInteger(e.instances)&&e.instances>=0,
      '实例归属不唯一 '+s.tag);
    requireData(s.captureLoss===false&&Array.isArray(s.currentWorkspace)&&
      [1,2,3,4,5].every(n=>ms(s.intervals?.['step'+n]?.ms)),'轨迹丢失或五步不完整 '+s.tag);
    tags.add(s.tag);sessions.add(m.sessionId);ops.add(m.operationId);
  }
  for(const n of tiers){
    const selected=samples.filter(x=>x.history===n).map(x=>({...x,engine:paired.get(x.tag)}));
    groups.push(summarizeSends(selected,'n'+n));
  }
  const ab=paths.filter(p=>!p.warmup);
  const keys=new Set(ab.map(x=>x.mode+'-'+x.round));
  requireData(ab.length===18&&ab.every(p=>p.instances?.length>0&&ms(p.post?.ms))&&
    ['mixed','native','forward'].every(mode=>[1,2,3,4,5,6].every(n=>keys.has(mode+'-'+n))),
    'Coder 路径对照不完整');
  groups.push(summarizePaths(ab));
  const exceptions=samples.filter(s=>s.terminal.guard||s.terminal.replies.some(r=>r.error))
    .map(s=>({tag:s.tag,reason:s.terminal.guard?'guard':'engine-error'}));
  const cases=[{case_id:'SEND-01',accepted:ops.size,normal:ops.size-exceptions.length,exceptions,
    exactThreadSamples:samples.filter(s=>s.thread?.length&&s.thread.every(t=>t.coverageStatus==='full')).length},
    {case_id:'SEND-02',measured:samples.length,ab:ab.length}];
  return {cases,groups};
}

export function bootResults(b,rounds){
  requireData(b.archiveFiles?.length===4&&['presets','mobilecoder-plugin-seed','node','python']
    .every(name=>b.archiveFiles.some(a=>a.name===name&&/^[a-f0-9]{64}$/i.test(a.sha256)))&&
    b.archiveFiles.find(a=>a.name==='python').sha256===b.files.sha256,'资源包指纹不一致');
  requireData(b.stats.length===4*rounds&&[1,2,3,4].every(n=>b.stats.filter(x=>x.group===n&&x.ok&&
    ms(x.cold)&&ms(x.warm)).length===rounds)&&new Set(b.stats.map(x=>x.name)).size===b.stats.length,'冷解压或复用矩阵不完整');
  requireData(b.markers.length===rounds&&b.markers.every(x=>x.allValid&&ms(x.restored)&&ms(x.missing)),'标记对照不完整');
  const modes=['test','extract','split','single','empty'];
  const files=b.files.samples;
  requireData(files.length===15&&modes.every(m=>[1,2,3].every(n=>files.some(x=>x.round===n&&x.mode===m&&ms(x.ms)))),'文件写入对照不完整');
  return {groups:[summarizeBoot(b)],cases:[{case_id:'BOOT-01',cold:b.stats.length,warm:b.stats.length},
    {case_id:'BOOT-02',markers:rounds,fileTests:files.length}]};
}

export function suiteMarkdown(run){
  const lines=['# 首发与启动性能专项','',run.runId+' · '+run.status+' · '+run.selected.join(' / '),'',
    run.mode==='replay'?'离线回放。没有向客户端发题、调用模型或解压资源。本次结果不追加到实测趋势。':
    '独立性能观测。用例完成表示取证完成，业务答案未评分。',''];
  if(run.error)lines.push('**未完成** '+run.error.message,'');
  if(run.product?.commit)lines.push('客户端提交 '+run.product.commit,'');
  for(const c of run.cases){
    const done=c.status==='completed';
    if(!done){lines.push('- '+c.case_id+' · '+c.status);continue}
    if(c.case_id==='SEND-01')lines.push('- SEND-01 收到 '+c.accepted+' 个独立受理回执，正常结束 '+c.normal+
      ' 轮，主线程关注窗完整 '+c.exactThreadSamples+' 轮。'+c.exceptions.map(x=>x.tag+' '+x.reason).join('、'));
    if(c.case_id==='SEND-02')lines.push('- SEND-02 五步观测 '+c.measured+' 轮，独立 Coder 对照 '+c.ab+' 轮。');
    if(c.case_id==='BOOT-01')lines.push('- BOOT-01 冷解压 '+c.cold+' 轮，热复用 '+c.warm+' 轮。测量范围为组件准备至 ready。');
    if(c.case_id==='BOOT-02')lines.push('- BOOT-02 标记验证 '+c.markers+' 轮，文件对照 '+c.fileTests+' 轮。');
  }
  if(run.evidence)for(const [name,file] of Object.entries(run.evidence))
    lines.push('','['+name+']('+encodeURI(file.replaceAll('\\','/')).replaceAll('(','%28').replaceAll(')','%29')+')');
  lines.push(...renderDiagnostics(run.diagnostics));
  return lines.join('\n')+'\n';
}
