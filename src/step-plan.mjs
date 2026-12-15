import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pythonCandidates } from './runtime-tools.mjs';

export function readTable(file, sheet, config) {
  const reader = fileURLToPath(new URL('./step_table.py', import.meta.url));
  let error;
  for (const python of pythonCandidates(config.pythonPath, config.clientRoot)) {
    const r = spawnSync(python, ['-X', 'utf8', '-B', reader, file, sheet || ''],
      { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
    if (r.status === 0) {
      return r.stdout.trim() ? r.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)) : [];
    }
    if (r.error?.code === 'ENOENT') continue;
    error = r.stderr?.trim() || r.error?.message;
    if (!error?.includes('openpyxl')) break;
  }
  throw Error(error || '未找到 Python 3，请检查 pythonPath');
}

const fields = {
  id: ['id','用例id','编号','用例编号','用例号','测试用例编号'],
  title: ['标题','名称','用例名称','用例标题','测试用例名称','测试用例标题','用例名'],
  priority: ['优先级','用例优先级'], module: ['模块','所属模块','功能模块','子模块'],
  prerequisites: ['前置条件','前提条件','先决条件','预置条件','测试前提'],
  steps: ['操作步骤','测试步骤','执行步骤','步骤','步骤描述','测试步骤描述'],
  expected: ['预期结果','预期','期望结果','预期输出','预期描述'],
  automation: ['是否自动化','自动化标记','自动化状态','自动化类型','是否需要自动化','自动化']
};
const positional = { id:0, priority:2, title:3, prerequisites:4, steps:5, expected:6, module:11, automation:18 };

function splitSteps(raw) {
  const items = [];
  for (const line of raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
    const match = line.match(/^(\d+)\s*[、.．)）:：]\s*(.*)$/);
    if (match) items.push({ n:Number(match[1]), text:match[2], numbered:true });
    else if (items.at(-1)?.numbered) items.at(-1).text += ' ' + line;
    else items.push({ n:items.length+1, text:line, numbered:false });
  }
  return items;
}

// Only a complete match can authorize a recipe. A cell is never used as a selector or executable.
const compact = text => text.replace(/[\s「」【】“”。，、；,]/g,'').replaceAll(':','：');
const preconditions = /^(?:已登录(?:MobileWork)?客户端|进入定时任务(?:页面|列表)?|已创建多个定时任务)$/i;
const batchRules = [
  {
    action:'selectOne', from:'batch',
    step:/^(?:点击(?:一个)?任务卡片(?:左上角)?(?:圆形)?勾选框|勾选一个(?:已启用的)?任务(?:卡片)?)$/,
    expect:/^(?:已选1项|选中一个任务|已选中1个任务)(?:删除按钮(?:可点击|可用))?$/,
  },
  {
    action:'enter', from:'list', to:'batch',
    step:/^点击(?:顶部)?批量管理(?:查看批量栏和任务卡片的显示状态)?$/,
    expect:/^(?:点击批量管理)?进入批量态(?:：?每张卡片左上角出现(?:圆形)?勾选框工具条下方出现批量栏(?:批量栏内容为：?全选已选N项删除退出)?)?$/,
  },
  {
    action:'select', from:'batch',
    step:/^点击任务卡片左上角(?:圆形)?勾选框(?:以及|再|并)?点击(?:批量栏中的)?全选(?:按钮)?(?:查看显示状态)?$/,
    expect:/^(?:点击全选会)?全部勾选列表内全部定时任务(?:未勾选任何任务时删除按钮置灰无法点击)?$/,
  },
  {
    action:'selectAll', from:'batch',
    step:/^点击(?:批量栏中的)?全选(?:按钮)?$/,
    expect:/^(?:点击全选会)?(?:全部勾选列表内全部定时任务|全部选中|全选成功|所有任务均被选中)$/,
  },
  {
    action:'deletePrompt', from:'batch',
    step:/^(?:勾选(?:启动|启用|已启用)?一个任务卡片)?点击(?:批量栏中的)?删除(?:按钮)?(?:查看结果)?$/,
    expect:/^(?:删除时)?(?:弹出|出现)?二次确认(?:提示)?(?:[：:]删除选中的[xX1]个任务[?？]此操作将永久删除选中的定时任务并停止其?所有后续运行(?:同时会删除选中任务的运行记录)?)?$/,
  },
  {
    action:'exit', from:'batch', to:'list',
    step:/^点击(?:批量栏中的)?退出(?:按钮)?(?:(?:或者|或)再次点击批量管理(?:按钮)?)?(?:查看结果)?$/,
    expect:/^(?:点击退出或再次点(?:击)?批量管理都会)?退出批量态并清空勾选$/,
  }
];

function mapBatch(row) {
  const reasons = [];
  const pre = splitSteps(row.prerequisites);
  for (const p of pre) if (!preconditions.test(compact(p.text))) reasons.push('未映射前置条件 ' + p.text);
  const steps = splitSteps(row.steps), expected = splitSteps(row.expected);
  if (!steps.length || steps.length !== expected.length) reasons.push('操作与预期条数不一致或为空');
  let state = 'list', selected = 0;
  const plan = steps.map(({n,text}, i) => {
    const result = expected[i];
    if (n !== i+1 || result?.n !== n) reasons.push('第 ' + (i+1) + ' 行步骤编号不连续或预期错位');
    const rule = batchRules.find(r => r.step.test(compact(text)));
    if (!rule) reasons.push('未映射操作 ' + n + ' ' + text);
    else {
      if (rule.from !== state) reasons.push('步骤 ' + n + ' 不符合页面状态 ' + state);
      if (rule.action === 'deletePrompt' && !text.includes('勾选') && selected !== 1)
        reasons.push('步骤 ' + n + ' 需要先勾选一个启用任务');
      if (rule.action === 'selectOne' && selected) reasons.push('步骤 ' + n + ' 已有选中项，需明确切换意图');
      if (['select','selectAll'].includes(rule.action) && selected === 'all')
        reasons.push('步骤 ' + n + ' 再次点击全选将取消勾选');
      if (!rule.expect.test(compact(result?.text || ''))) reasons.push('未映射预期 ' + n + ' ' + (result?.text || ''));
      state = rule.to || state;
      selected = ({selectOne:1,deletePrompt:1,select:'all',selectAll:'all'})[rule.action] ?? 0;
    }
    return { n, text, expected:result?.text || '', action:rule?.action ?? null };
  });
  return { adapter:'automation.batch', plan, reasons };
}

export function planTable(records, { ids = [], includeManual = false } = {}) {
  if (includeManual && !ids.length) throw Error('--include-manual 必须同时指定 --case 编号');
  let columns;
  const rows = [], seen = new Set();
  for (const [sheet, line, cells] of records) {
    const normalized = cells.map(c => c.toLowerCase().replace(/\s/g,''));
    const header = Object.fromEntries(Object.entries(fields).map(([key,names]) =>
      [key,normalized.findIndex(c => names.includes(c))]));
    if (header.steps >= 0 && header.expected >= 0) {
      if (header.id < 0 || header.title < 0) throw Error('表头需要 ID 和用例标题');
      columns = header;
      continue;
    }
    if (!cells.some(Boolean)) continue;
    const row = { sheet, line };
    for (const [key,i] of Object.entries(columns || positional)) row[key] = cells[i] || '';
    const link = row.id.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (link) { row.id = link[1]; row.source = link[2]; }
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(row.id)) throw Error('第 ' + line + ' 行编号缺失或不合法，请核对表头');
    if (seen.has(row.id.toUpperCase())) throw Error('重复编号 ' + row.id);
    seen.add(row.id.toUpperCase());
    if (ids.length && !ids.includes(row.id)) continue;
    const mapping = /定时任务/.test(row.title + row.module + row.prerequisites)
      ? mapBatch(row) : {adapter:null, plan:[], reasons:['未映射模块 '+(row.module || row.title)]};
    if (!row.title) mapping.reasons.push('缺少标题');
    const manual = /^(否|无|手动|手工|不需要|无需自动化|不自动化|不适合自动化|仅手工|手工测试)$/.test(row.automation) ||
      cells.some(c => c === '无需自动化');
    const status = manual && !includeManual ? 'skipped_manual' : mapping.reasons.length ? 'needs_mapping' : 'ready';
    rows.push({...row,...mapping,manual,status});
  }
  for (const id of ids) if (!rows.some(r => r.id === id)) throw Error('未找到用例 ' + id);
  if (!rows.length) throw Error('未读到用例，请检查文件或工作表');
  return rows;
}
