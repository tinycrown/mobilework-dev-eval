import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig,projectRoot } from '../src/config.mjs';
import { planTable,readTable } from '../src/step-plan.mjs';
import { pythonCandidates } from '../src/runtime-tools.mjs';

const config = await loadConfig();
const file = name=>path.join(projectRoot,'examples/steps',name);
const header = [null,1,['步骤描述','预期结果','用例ID','测试用例名称','是否自动化','前置条件']];
const sample = ['点击【批量管理】','进入批量态','QA-101','定时任务管理','是','已创建多个定时任务'];
const plan = (...changes) => planTable([header,[null,2,Object.assign([...sample],...changes)]])[0];
async function temp(t) {
  const directory = await mkdtemp(path.join(tmpdir(),'step-test-'));
  t.after(()=>rm(directory,{force:true,recursive:true,maxRetries:5}));
  return directory;
}

test('原始 Markdown 首行是数据，链接只取编号，跳过标记需要按编号覆盖',()=>{
  const rows = readTable(file('5164.md'),'',config);
  const [r] = planTable(rows);
  assert.equal(r.id,'5164');
  assert.equal(r.priority,'高');
  assert.equal(r.module,'定时任务管理');
  assert.equal(r.automation,'无需自动化');
  assert.equal(r.status,'skipped_manual');
  assert.deepEqual(r.plan.map(s=>s.action),['enter','select','deletePrompt','exit']);
  assert.deepEqual(r.reasons,[]);
  assert.throws(()=>planTable(rows,{includeManual:true}),/--case/);
  assert.equal(planTable(rows,{ids:['5164'],includeManual:true})[0].status,'ready');
  assert.throws(()=>planTable(rows,{ids:['5111']}),/未找到/);
});

test('多行 CSV 支持多用例、不同步骤和筛选',()=>{
  const rows = readTable(file('批量管理.csv'),'',config);
  assert.deepEqual(planTable(rows).map(r=>r.status),['ready','ready']);
  assert.deepEqual(planTable(rows,{ids:['SCHED-CANCEL']})[0].plan.map(s=>s.action),['enter','deletePrompt','exit']);
});

test('乱序表头、单选和独立的删除步骤，无需硬编码 5164',()=>{
  assert.equal(plan({4:'否'}).status,'skipped_manual');
  const row = plan({0:'点击批量管理\n勾选一个任务\n点击删除\n点击退出',
    1:'进入批量态\n已选1项，删除按钮可点击\n二次确认\n退出批量态并清空勾选'});
  assert.equal(row.status,'ready');
  assert.deepEqual(row.plan.map(s=>s.action),['enter','selectOne','deletePrompt','exit']);
});

test('未知动作、额外写入、未知预期、错误次序和缺少前置条件不执行',()=>{
  for (const change of [
    {0:'点击批量管理并确认删除全部任务'}, {0:'点击全选',1:'全选成功'},
    {0:'1.点击批量管理\n2.点击删除',1:'1.进入批量态\n2.弹出二次确认'},
    {0:'1.点击批量管理',1:'2.进入批量态'}, {1:'进入批量态并持久化'},
    {1:''}, {3:'另一个模块',5:''}, {5:'请先启动生产服务'}, {0:'[未执行公式]'},
  ]) assert.equal(plan(change).status,'needs_mapping',JSON.stringify(change));
  assert.throws(()=>plan({2:'../case'}),/编号/);
  assert.throws(()=>planTable([header,[null,2,sample],[null,3,sample]]),/重复/);
});

test('TSV 导入保留缺口，不影响已知行',async t=>{
  const dir = await temp(t);
  const input = path.join(dir,'数据.tsv');
  await writeFile(input,'\ufeff'+[header[2],sample,['点击下载','已下载','B2','下载管理']].map(row=>row.join('\t')).join('\r\n'));
  const rows = planTable(readTable(input,'',config));
  assert.deepEqual(rows.map(r=>r.status),['ready','needs_mapping']);
});

test('Excel 按名称选表，保留换行与来源，不执行公式',async t=>{
  const dir = await temp(t);
  const input = path.join(dir,'数据.xlsx');
  const py = pythonCandidates(config.pythonPath,config.clientRoot).find(command =>
    spawnSync(command,['-c','import openpyxl'],{windowsHide:true}).status === 0);
  if (!py) return t.skip('未安装 openpyxl');
  const result = spawnSync(py,['-X','utf8','-c',[
    'from openpyxl import Workbook',
    'import sys',
    'book=Workbook()',
    's=book.create_sheet("列表")',
    's.append(["用例ID","用例标题","测试步骤","预期结果"])',
    's.append([22,"定时任务","1、点击批量管理\\n2、点击全选","1、进入批量态\\n2、全选成功"])',
    's.append([23,"定时任务","=1+1","进入批量态"])',
    'book.save(sys.argv[1])'
  ].join('\n'),input],{encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  const rows = planTable(readTable(input,'列表',config));
  assert.equal(rows[0].sheet,'列表');
  assert.equal(rows[0].id,'22');
  assert.equal(rows[0].plan.length,2);
  assert.equal(rows[0].status,'ready');
  assert.equal(rows[1].status,'needs_mapping');
});

test('隔离 Electron 连跑两行，前题退出不会结束宿主，逐步落盘截图及结果',
  {skip:!process.env.MOBILEWORK_EVAL_TEST_ELECTRON},async t=>{
  const dir = await temp(t);
  const child = spawnSync(process.execPath,['scripts/steps.mjs','--input',file('批量管理.csv'),'--run','--output',dir],
    {cwd:projectRoot,windowsHide:true,encoding:'utf8',timeout:90000});
  assert.equal(child.status,0,child.stdout+child.stderr);
  const root = path.join(dir,(await readdir(dir))[0]);
  const run = JSON.parse(await readFile(path.join(root,'run.json'),'utf8'));
  assert.deepEqual(run.counts,{passed:2});
  assert.equal(run.rows[1].stepsResult[1].observations.find(o=>o.state.dialog)?.state.dialog.cancel,true);
  for (const row of run.rows) {
    assert.ok(row.stepsResult.every(s=>s.status==='passed'));
    const images = row.stepsResult.flatMap(s=>s.observations.filter(o=>o.image));
    assert.ok(images.length>=3);
    assert.equal(row.rendererErrors,undefined);
  }
});
