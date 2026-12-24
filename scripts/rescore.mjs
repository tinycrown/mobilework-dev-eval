#!/usr/bin/env node
// Read trusted local eval runs only. No CDP, clients, model calls, official
// scorers, or generated scripts are launched. Office inspection uses stdlib.
import path from 'node:path';
import {readFile,writeFile,mkdir,realpath,stat} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {gradeCase,passesStrictCase} from '../src/grade.mjs';
import {exactFile} from '../src/delivery-evidence.mjs';
import {sha256File} from '../src/hash.mjs';
import {findAcceptedPromptRequest,findPromptReceipt} from '../src/submission-receipt.mjs';
import {desktopSample} from '../src/desktop-send-evidence.mjs';
import {networkRequestPhases} from '../src/network-analysis.mjs';
import {summarizeSends} from '../src/perf-diagnostics.mjs';

const read=async f=>JSON.parse((await readFile(f,'utf8')).replace(/^\uFEFF/,''));
const relative=(dir,file)=>path.relative(dir,file).replaceAll('\\','/');
const count=(items,key)=>Object.fromEntries([...Map.groupBy(items,x=>x[key])].map(([k,v])=>[k,v.length]));
const pct=(a,r)=>a.length?[...a].sort((x,y)=>x-y)[Math.ceil(r*a.length)-1]:null;
const exists=async file=>(await stat(file).catch(()=>null))?.isFile();

export async function selections(index){
  let folder=path.dirname(index);
  let items;
  if(index.endsWith('.json')){
    const run=await read(index);
    items=run.cases.map(c=>({id:c.case_id,result:c.result,status:c.status,before:c.business,strict:c.strictPassed}));
  }else{
    const lines=(await readFile(index,'utf8')).split(/\r?\n/).filter(l=>/^\|\s*\[/.test(l));
    items=lines.map(line=>{
      const [,anchor,,status,grade,strict]=line.split('|').map(x=>x.trim());
      const match=anchor.match(/^\[([\w-]+)\]\((.+\/result\.json)\)$/);
      if(!match || !['passed','failed','unverified','—'].includes(grade.replace('（复核）','')))throw Error('合并清单格式无效 '+anchor);
      return {id:match[1],result:match[2],status,before:grade.replace('（复核）',''),strict:strict==='通过'};
    });
  }
  if(!items.length||new Set(items.map(i=>i.id)).size!==items.length)throw Error('清单为空或存在重复用例');
  return items.map(i=>({...i,file:path.resolve(folder,i.result)}));
}

async function checkedFile(root,file){
  const match=await exactFile(root,relative(root,file));
  if(!match)throw Error('文件不在本次证据目录或不存在 '+path.basename(file));
  return match.file;
}

async function auditFiles(job,row,grading){
  const snapshots=new Map(),digests=[];
  for(const turn of row.turns??[]){
    for(const item of turn.outputs??[]){
      if(item.sha256)snapshots.set(path.resolve(job.output_dir,item.name),item.sha256);
    }
    for(const item of turn.deliveries??[]){
      if(item.sha256)snapshots.set(path.resolve(job.workspace,item.name),item.sha256);
    }
  }
  for(const [file,digest] of snapshots){
    const root=job.workbuddy_fixture?job.output_dir:job.workspace;
    const actual=await exactFile(root,relative(root,file));
    const ok=!!actual && await sha256File(actual.file)===digest;
    digests.push({name:relative(job.workspace,file),source:'snapshot',sha256:digest,ok});
  }
  for(const c of grading.checks){
    const via=c.detail?.via??c.detail;
    if(via?.source!=='receipt-rescan')continue;
    const index=await exactFile(job.workspace,'.mobilework/ai-label/index.json');
    const record=index && (await read(index.file).catch(()=>null))?.files?.[via.name];
    const at=Date.parse(record?.appliedAt);
    const ok=record?.status==='applied' && record.labeledHash===via.sha256 && at>=row.started_at && at<=row.ended_at;
    digests.push({name:via.name,source:'receipt-and-label',sha256:via.sha256,ok});
  }
  if(digests.some(d=>!d.ok)){
    grading.checks.push({label:'历史产物指纹缺失或与当前文件不一致',status:'unverified'});
    grading.business='unverified';
    grading.evidence='partial';
  }
  return digests;
}

export async function rescore(index,out){
  index=await realpath(index);
  const root=path.dirname(path.dirname(index));
  const list=await selections(index);
  const results=[],batches=new Map();
  for(const entry of list){
    const file=await checkedFile(root,entry.file),row=await read(file);
    const original=await checkedFile(root,path.join(row.workspace,'..','job.json'));
    const job=await read(original);
    // A historical job may point to another machine's Python executable.
    delete job.pythonPath;
    if(job.run_id!==row.run_id||!row.run_id||entry.id!==row.case_id||entry.id!==job.case_id||
        row.status!==entry.status||path.relative(path.dirname(original),job.folder)||
        path.relative(job.workspace,row.workspace)||path.relative(job.workspace,path.join(job.folder,'workspace'))||
        path.relative(job.output_dir,job.workbuddy_fixture?path.join(job.folder,'desktop-observed'):path.join(job.workspace,'output')))
      throw Error('用例或工作区归属不符 '+entry.id);
    const batch=path.resolve(job.folder,'../..');
    const item={id:entry.id,flow:row.status,source:relative(out,file),resultHash:await sha256File(file),
      before:entry.before,raw:row.grading?.business??null,strictBefore:entry.strict};
    results.push(item);
    if(row.status!=='completed'){
      item.after=entry.before;item.strict=false;item.reason=row.error?.code??row.reason??'无完成终态';
      continue;
    }
    const grading=await gradeCase(job,row);
    item.hashes=await auditFiles(job,row,grading);
    item.grading=grading;
    item.after=grading.business;
    item.strict=passesStrictCase({...row,grading});
    item.receipts=(row.turns??[]).filter(t=>t.submit_channel!=='desktop-loopback-engine').map(t=>{
      const req=row.workspace_network??t.network??[];
      return {accepted:!!findAcceptedPromptRequest(req,row.workspaceId,t),operation:!!findPromptReceipt(req,row.workspaceId,t),
        requestId:t.submit_request_id,header:t.operation_header??null};
    });
    if(row.first_send_probe){
      if(!batches.has(batch))batches.set(batch,[]);
      batches.get(batch).push({item,row});
    }
  }
  for(const [base,items] of batches){
    const timeline=path.join(base,'network-timeline.ndjson');
    if(!await exists(timeline))continue;
    const events=(await readFile(await checkedFile(root,timeline),'utf8')).split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
    const requests=networkRequestPhases(events);
    for(const {item,row} of items)item.timing=desktopSample(row,requests);
  }
  const done=results.filter(i=>i.flow==='completed');
  const samples=done.map(i=>i.timing).filter(Boolean);
  const timing=summarizeSends(samples);
  const stages=timing.series.filter(s=>/\.step\d$/.test(s.id)).map(s=>{
    const values=samples.map(t=>t.intervals?.[s.id.split('.')[1]]?.ms).filter(Number.isFinite);
    return {...s,p95Ms:pct(values,0.95)};
  });
  const receipts=done.flatMap(i=>i.receipts);
  const hashes=done.flatMap(i=>i.hashes);
  const summary={cases:list.length,completed:done.length,flow:count(results,'flow'),before:count(done,'before'),
    after:count(done,'after'),strictBefore:done.filter(i=>i.strictBefore).length,strict:done.filter(i=>i.strict).length,
    hashes:count(hashes,'source'),hashMismatch:hashes.filter(d=>!d.ok).length,
    turns:receipts.length,accepted:receipts.filter(r=>r.accepted).length,operations:receipts.filter(r=>r.operation).length,
    timing:{batches:batches.size,probes:timing.total,observed:timing.observed,phases:timing.phases,stages}};
  const gaps=done.filter(i=>i.after==='passed'&&!i.strict&&i.grading.missing?.some(s=>/operationId|操作回执/.test(s)));
  const lines=['# 自动化测试离线复评','',
    '['+list.length+' 题原清单]('+relative(out,index)+') · [逐题断言、时间戳与指纹](rescore.json)','',
    '只复评已完成的 '+done.length+' 题，其他 '+(list.length-done.length)+' 题保留执行状态。未启动客户端或模型，也没有调用外部评分服务。','',
    '| 指标 | 原清单 | 本次 |','|---|---:|---:|',
    ...['passed','failed','unverified'].map((k,i)=>'| '+['业务通过','业务失败','未核验'][i]+' | '+(summary.before[k]??0)+' | '+(summary.after[k]??0)+' |'),
    '| 严格通过 | '+summary.strictBefore+' | '+summary.strict+' |','',
    '业务通过但严格未通过 '+done.filter(i=>i.after==='passed'&&!i.strict).length+' 题，其中 '+gaps.length+' 题缺少有效操作回执，部分还需人工复核。缺少历史响应头的来源无法从旧轨迹推断。','',
    '核对 '+hashes.length+' 份文件指纹，其中 '+(summary.hashes['receipt-and-label']??0)+' 份由原回合交付回执和标识索引交叉验证。未通过指纹验证 '+summary.hashMismatch+' 份。','',
    '## 评分变化','','| 用例 | 原业务 | 复评 | 本次核验 |','|---|---|---|---|'];
  const link=i=>'['+i.id+']('+i.source+')';
  const reasons=i=>i.grading.checks.filter(c=>c.status!=='passed').map(c=>c.label).join('、');
  for(const i of done.filter(i=>i.before!==i.after)){
    const fixed=i.grading.checks.filter(c=>c.status==='passed' && !/输入指纹|预期轮次/.test(c.label)).map(c=>c.label);
    lines.push('| '+[link(i),i.before,i.after,reasons(i)||fixed.join('、')].join(' | ')+' |');
  }
  lines.push('','## 首发采集','','桌面 '+receipts.length+' 轮，原消息匹配 HTTP 204 共 '+summary.accepted+' 轮，严格操作回执 '+summary.operations+' 轮。采集缺项不使用其他编号填补。','',
    '首发探针 '+timing.total+' 题，按批次、工作区、请求编号和时间对齐 '+timing.observed+' 题，其中 '+timing.phases+' 题有完整内部五步。以下数据只统计对应阶段有直接证据的样本。','',
    '| 首发阶段 | 样本 | 中位数 ms | P95 ms | 最大 ms |','|---|---:|---:|---:|---:|',
    ...stages.map(s=>'| '+[s.label,s.count,s.medianMs,s.p95Ms,s.maxMs].map(v=>v??'—').join(' | ')+' |'),
    '','## 逐题记录','','| 原始结果 | 执行 | 原业务 | 复评 | 严格 | 未通过或待核验项 |','|---|---|---|---|---|---|');
  for(const i of results)lines.push('| '+[link(i),i.flow,i.before,i.after,i.strict?'通过':'—',
    (i.grading?reasons(i)||i.grading.manualReview?.map(c=>c.label).join('、')||i.grading.missing?.[0]||'—':'未复评').replaceAll('|','／')].join(' | ')+' |');
  await mkdir(out,{recursive:false});
  await writeFile(path.join(out,'rescore.json'),JSON.stringify({summary,results},null,2)+'\n',{flag:'wx'});
  await writeFile(path.join(out,'离线复评.md'),lines.join('\n')+'\n',{flag:'wx'});
  return summary;
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const {values}=parseArgs({options:{index:{type:'string'},out:{type:'string'}}});
  if(!values.index)throw Error('请指定 --index <run.json 或合并进度.md>，可用 --out 指定新目录');
  const index=path.resolve(values.index),out=path.resolve(values.out??path.join(path.dirname(index),'rescore-'+Date.now()));
  console.log(JSON.stringify({out,...await rescore(index,out)},null,2));
}
