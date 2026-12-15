import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.mjs';
import { atomicWrite, saveJson, cleanText } from '../src/storage.mjs';
import { planTable, readTable } from '../src/step-plan.mjs';
import { buildFixture } from '../src/step-fixture.mjs';

const help = 'npm run steps -- --input <文件> [--sheet 工作表] [--case 编号] [--include-manual] [--plan | --run] [--client-root 目录] [--output 报告父目录]';
const labels = {ready:'可执行',skipped_manual:'按标记跳过',needs_mapping:'待映射',passed:'通过',failed:'断言失败',blocked:'执行受阻'};
const safe = value => cleanText(value).replace(/[<>|[\]\r\n]/g,' ');

function summarize(rows) {
  const checks = {}, pending = new Map(), counts = {};
  for (const row of rows) {
    counts[row.status] = (counts[row.status] || 0)+1;
    for (const check of row.checks || []) {
      const metric = checks[check.kind] ??= {passed:0,total:0};
      metric.total++;
      if (check.passed) metric.passed++;
    }
    if (row.status === 'needs_mapping') for (const reason of new Set(row.reasons)) {
      if (!pending.has(reason)) pending.set(reason,[]);
      pending.get(reason).push(row.id);
    }
  }
  const gaps = Array.from(pending,([reason,ids])=>({reason,ids})).sort((a,b)=>b.ids.length-a.ids.length);
  return {checks,counts,gaps,completed:rows.filter(r=>r.execution === 'completed').length};
}

function report({mode,clientRoot,rows,counts,checks,gaps,completed}) {
  const lines = ['# 表格用例'+(mode === 'plan'?'预览':'隔离页面测试'),'',
    '客户端目录 ' + safe(clientRoot),'',
    '定时任务页面使用隔离账号和三个临时任务。只验证删除提示并取消。登录、真实调度、持久化删除不在本次范围内。','',
    Object.entries(counts).map(([k,n])=>labels[k]+' '+n).join(' · '),''];
  if (mode !== 'plan') lines.push('流程完成 '+completed+' 条 · '+
    Object.entries(checks).map(([k,c])=>k+'通过 '+c.passed+'/'+c.total).join(' · '),'');
  if (gaps.length) {
    lines.push('## 待映射清单','','| 原因 | 涉及用例 |','| --- | --- |');
    for (const gap of gaps) lines.push('| '+safe(gap.reason)+' | '+gap.ids.join('、')+' |');
    lines.push('');
  }
  lines.push('## 用例结果','','| 编号 | 用例 | 流程 | 结果 | 说明 |','| --- | --- | --- | --- | --- |');
  for (const row of rows) {
    const details = row.error || row.checks?.filter(c=>!c.passed).map(c=>c.label).join(' / ') ||
      row.reasons.join(' / ') || (row.manual ? '原表标记为手动或无需自动化' : '');
    lines.push('| '+[row.id,safe(row.title),row.execution || '未执行',labels[row.status],safe(details)].join(' | ')+' |');
  }
  for (const row of rows) {
    lines.push('','## '+row.id+' '+safe(row.title),'','前置条件 '+safe(row.prerequisites || '无'),'');
    if (row.stepsResult) lines.push('[查看逐步记录](cases/case-'+row.id+'/result.json)','');
    if (row.rendererErrors?.length) lines.push('采集提示 '+safe(row.rendererErrors.join(' / ')),'');
    if (!row.plan.length) lines.push('原始操作 '+safe(row.steps),'','原始预期 '+safe(row.expected),'');
    for (const step of row.stepsResult || row.plan) {
      lines.push('### '+step.n+' '+safe(step.text),'','预期 '+safe(step.expected),'',
        '映射 '+(step.action || '待补充')+' · '+(labels[step.status] || step.status || '未执行'),'');
      for (const check of step.assertions || []) lines.push('- '+(check.passed?'通过':'**失败**')+' · '+check.kind+' · '+check.label);
      for (const {state,name,image} of step.observations || []) {
        if (state.dialog) lines.push('','实测文案 '+safe(state.dialog.content));
        if (name==='batch' && state.boxes[0]) {
          const b = state.boxes[0];
          lines.push('','首个勾选框 '+b.width+' × '+b.height+' px，圆角 '+b.radius);
        }
        if (image) lines.push('','['+name+' 截图](cases/case-'+row.id+'/'+image+')');
      }
      lines.push('');
    }
  }
  return lines.join('\n')+'\n';
}

async function execute(config,output,count) {
  const fixture = await mkdtemp(path.join(tmpdir(),'mw-steps-'));
  try {
    const binary = await buildFixture(config.clientRoot,fixture);
    const env = {...process.env};
    delete env.ELECTRON_RUN_AS_NODE;
    const host = fileURLToPath(new URL('./steps-electron.cjs',import.meta.url));
    await new Promise((resolve,reject)=>{
      const child = spawn(binary,[host,fixture,output],{env,windowsHide:true,stdio:'inherit',
        timeout:Math.min(2_147_483_647,30000+count*30000)});
      child.on('error',reject);
      child.on('close',(code,signal)=>code===0 ? resolve() : reject(Error('隔离页面进程退出 '+(signal || code))));
    });
  } finally {
    await rm(fixture,{recursive:true,force:true,maxRetries:4,retryDelay:200});
  }
}

async function main() {
  const str = {type:'string'}, flag = {type:'boolean'};
  const {values:v} = parseArgs({options:{input:str,sheet:str,config:str,'client-root':str,output:str,
    case:{type:'string',multiple:true},'include-manual':flag,run:flag,plan:flag,help:flag}});
  if (v.help) return console.log(help);
  if (!v.input || (v.run && v.plan)) throw Error(help);
  const config = await loadConfig(v.config,v['client-root'] ? {clientRoot:path.resolve(v['client-root'])} : {});
  const plan = planTable(readTable(path.resolve(v.input),v.sheet,config),{
    ids:v.case,includeManual:v['include-manual']
  });
  const base = path.resolve(v.output || config.outputDir);
  await mkdir(base,{recursive:true});
  const output = await mkdtemp(path.join(base,'steps-'+new Date().toISOString().replace(/[:.]/g,'-')+'-'));
  console.log(output);
  await saveJson(path.join(output,'plan.json'),plan);
  const rows = [], ready = plan.filter(r=>r.status==='ready');
  const startedAt = new Date().toISOString();
  let failure;
  if (v.run && ready.length) {
    try { await execute(config,output,ready.length); }
    catch (e) { failure = e.message; console.error(e.message); }
  }
  for (const row of plan) {
    if (!v.run || row.status !== 'ready') { rows.push(row); continue; }
    try {
      rows.push(JSON.parse(await readFile(path.join(output,'cases','case-'+row.id,'result.json'),'utf8')));
    } catch (e) {
      rows.push({...row,status:'blocked',execution:'blocked',error:failure || e.message});
    }
  }
  const run = {mode:v.run?'component':'plan',clientRoot:config.clientRoot,startedAt,endedAt:new Date().toISOString(),
    source:path.basename(v.input),...summarize(rows),rows, failure};
  const {counts} = run;
  await saveJson(path.join(output,'run.json'),run);
  await atomicWrite(path.join(output,'报告.md'),report(run));
  console.log(JSON.stringify(counts));
  if (failure || counts.blocked) process.exitCode = 2;
  else if (v.run && (counts.needs_mapping || counts.failed || !ready.length)) process.exitCode = 1;
}
main().catch(error=>{console.error(error.message);process.exitCode=2;});
