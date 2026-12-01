import path from 'node:path';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sha256File } from './hash.mjs';

const exec = promisify(execFile);
const officeAudit = fileURLToPath(new URL('./office_audit.py',import.meta.url));
const decimal = s => typeof s === 'string' && /^\d+(?:\.\d+)?$/.test(s)
  ? s.replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'') : null;
const check = (label, result, detail) => ({label,status: result == null ? 'unverified' : result ? 'passed' : 'failed',detail});
const filename = p => path.basename(p).toLowerCase();

async function safeOutput(job, name) {
  if (!name || path.basename(name) !== name) throw new Error('无效输出文件名');
  const file = path.join(job.output_dir,name);
  const stat = await lstat(file);
  if (!stat.isFile() || await realpath(file) !== path.join(await realpath(job.output_dir),name)) throw new Error('产物不是真实的工作区输出文件');
  return {file,stat};
}
async function jsonFile(file) {
  if ((await lstat(file)).size > 16*1024*1024) throw new Error('结构化产物超过 16 MiB 核验上限');
  return JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
}

function checkApproval(job, row, turn) {
  const a = row.scenario_evidence?.approval;
  if (!a?.request_id || !a.read?.callID || !a.read?.messageID || !a.http_reply || !a.child_session_id) return [check('审批请求、子调用和按钮回执',null)];
  const allow = job.case_id === 'INT-02';
  const r = a.http_reply;
  const joined = (a.final_reads ?? []).find(x => x.callID === a.read.callID && x.messageID === a.read.messageID);
  return [
    check('父轮和子会话属于本题',a.parent_message_id === turn.messageID && a.parent_session_id === turn.sessionId && Boolean(a.task_call_id)),
    check('按钮决策与同一审批 HTTP 回执一致',a.label === (allow?'允许一次':'拒绝') && r.permission_reply === (allow?'once':'reject') &&
      r.method === 'POST' && r.path?.endsWith('/permission/'+a.request_id+'/reply') && r.http_status >= 200 && r.http_status < 300),
    check('子工具读取终态',!joined ? null : allow ? joined.status === 'completed' && joined.contains_code === true :
      joined.status === 'error' && Boolean(joined.error) && a.final_reads.every(x => x.status !== 'completed' && !x.contains_code)),
    check('父轮可见回复与读取决策一致',turn.visible_text != null ? turn.visible_text.includes('PERM-7653') === allow : null)
  ];
}
function checkSwitch(row,turn) {
  const w = row.scenario_evidence?.workspace;
  if (!w?.peer_view || w.switches?.length !== 2 || !w.background_assistant_id) return [check('工作区往返和后台完成回执',null)];
  const [b,a]=w.switches;
  return [
    check('任务在 B 驻留期间后台完成',w.accepted_at <= b.entered_at && b.entered_at <= w.background_completed_at && w.background_completed_at <= a.entered_at),
    check('B 未展示 A，A 返回正确轮次',w.workspace_a !== w.workspace_b && w.sessionId === turn.sessionId && w.parent_message_id === turn.messageID &&
      w.peer_view.matches && w.peer_view.original_visible === false && b.target_id === w.workspace_b && a.target_id === w.workspace_a &&
      Array.isArray(b.listed_session_ids) && !b.listed_session_ids.includes(turn.sessionId) && a.listed_session_ids?.includes(turn.sessionId)),
    check('后台与返回时助手回复一致',turn.assistant_message_id === w.background_assistant_id && w.background_text?.includes('RUN-A-294') && turn.visible_text?.includes('RUN-A-294'))
  ];
}
function readInput(tool) {
  if (tool.status !== 'completed' || !/read|document|spreadsheet/i.test(tool.name ?? '')) return [];
  const input = tool.input;
  if (typeof input === 'string') return [input];
  if (!input || typeof input !== 'object') return [];
  return Object.entries(input).filter(([key,val]) => /path|file|uri/i.test(key) && typeof val === 'string').map(([,val])=>val);
}
function simpleAttachmentChecks(job,row,turn) {
  const name = filename(job.attachments[0]);
  const draft = row.scenario_evidence?.in_draft;
  const reads = (turn.tools ?? []).filter(t => t.callId && readInput(t).some(p => filename(p) === name));
  const oracle = job.expected.oracle;
  const checks = [
    check('本题单一附件出现在草稿', Array.isArray(draft) ? isDeepStrictEqual(draft.map(filename), [name]) : null),
    check('本轮工具实际读取 '+name, reads.length > 0 || null),
  ];
  // Accept complete, unambiguous answer forms; leave paraphrases for review.
  const plain = String(turn.visible_text ?? '').replace(/[\x60*_]/g,'').trim();
  const parts = plain.split(/[\n;；。]+/).map(s => s.trim().replace(/^[-•]\s*/,'')).filter(Boolean);
  if (job.case_id === 'FIL-01') {
    const fields = parts.flatMap(s => s.split(/\s*[,，、]\s*/));
    const order = fields.map(s => s.trim().replace(/^工单(?:号|编号)\s*[:：]?\s*/, ''));
    const due = fields.map(s => s.trim().replace(/^截止日期\s*[:：]?\s*/, ''));
    const known = fields.length === 2 && order.some(s=>/^MW-[\w-]+$/.test(s)) && due.some(s=>/^\d{4}-\d{2}-\d{2}$/.test(s));
    checks.push(check('工单号与截止日期', known ? order.includes(oracle.order) && due.includes(oracle.due) : null));
  } else if (job.case_id === 'FIL-02') {
    const items = parts.map(s => s.replace(/[\s:：，,]+/g,''));
    checks.push(check('仅列出两个正确的负责人及对应待办',
      /顾晨|更新台账/.test(plain) ? false : items.length===2 && items.includes('林夕核对合同期限') && items.includes('周末寄出回执') ? true : null));
  } else {
    const items = parts.map(s => s.replace(/\s+/g,''));
    const numeric = (keys) => {
      const match = items.map(s=>s.match(new RegExp('^(?:'+keys+')[:：]?(\\d+(?:\\.\\d+)?)(?:行|条|元)?$'))).find(Boolean);
      return match ? Number(match[1]) : null;
    };
    const rows = numeric('数据行数|行数|记录数|记录条数');
    const amount = numeric('合计金额|金额合计|总金额|金额总和');
    const first = items.map(s=>s.match(/^(?:首条商品名?|第一条商品名?)[:：]?(.+)$/)).find(Boolean)?.[1];
    checks.push(check('CSV 记录数',rows==null ? null : rows===oracle.rows));
    checks.push(check('CSV 金额合计',amount==null ? null : amount===oracle.total));
    checks.push(check('保留商品名内逗号',first==null ? null : first===oracle.first_item));
    checks.push(check('回答中的三项结果可唯一解析',items.length===3 || null));
  }
  return checks;
}

function checkFiles(job,row,turn) {
  const draft = row.scenario_evidence?.in_draft;
  const names=job.attachments.map(filename);
  const checks=[check('同一草稿的三个附件',Array.isArray(draft) ? isDeepStrictEqual(draft.map(filename).sort(),[...names].sort()) : null)];
  const text = turn.visible_text ?? '';
  const values=[/MW-TEST-021/,/(?<![\d.])100(?:\.0+)?(?![\d.])/,/黎明/];
  const mentions=[...text.matchAll(/work-order\.txt|orders\.csv|delivery\.docx/ig)];
  names.forEach((name,i) => {
    const snippets=mentions.flatMap((m,idx)=>m[0].toLowerCase()===name ? [text.slice(m.index,mentions[idx+1]?.index ?? text.length)] : []);
    checks.push(check(name+' 的值',values[i].test(text) ? snippets.some(s=>values[i].test(s)) || null : false));
    const read=(turn.tools ?? []).some(tool=>readInput(tool).some(p=>path.win32.basename(p.replaceAll('/','\\')).toLowerCase()===name));
    checks.push(check(name+' 的本轮实际读取',read || null));
  });
  return checks;
}
function sameExpected(name, expected, actual) {
  if (name === 'total_amount') return decimal(expected) !== null && decimal(expected) === decimal(actual);
  if (name === 'region_amount') return !!actual && isDeepStrictEqual(Object.keys(actual).sort(),Object.keys(expected).sort()) &&
    Object.entries(expected).every(([region,v])=>decimal(actual[region]) === decimal(v));
  if (Array.isArray(expected)) return Array.isArray(actual) && isDeepStrictEqual([...expected].sort(),[...actual].sort());
  return actual === expected;
}
async function officeChecks(job) {
  const candidates = job.pythonPath ? [job.pythonPath] : process.platform==='win32' ? ['python','py'] : ['python3','python'];
  for (const exe of candidates) {
    try {
      const args = exe === 'py' ? ['-3'] : [];
      const {stdout} = await exec(exe,[...args,'-I','-X','utf8',officeAudit,path.join(job.folder,'job.json')],{timeout:20000,windowsHide:true,maxBuffer:1024*1024});
      return JSON.parse(stdout);
    } catch(e) {
      if (job.pythonPath || exe === candidates.at(-1)) return [check('Office 文件内容核验',null,'Python 3 核验未完成: '+String(e.code ?? e.name))];
    }
  }
}
async function checkOps(job,turns) {
  const checks=[];
  const files = new Map();
  for(const name of job.expected.files ?? []) {
    try {
      const {file,stat}=await safeOutput(job,name);
      checks.push(check('已生成 '+name,stat.size>0));
      if (stat.size) files.set(name,file);
    } catch(e) { checks.push(check('已生成 '+name,e.code==='ENOENT' ? false : null,e.message)); }
  }
  const ref = (await jsonFile(job.reference_path)).expected;
  if(job.case_id==='OPS-C09' || job.case_id==='OPS-C03') {
    const name=job.case_id==='OPS-C09' ? 'etl_summary.json' : 'fact_check.json';
    if(files.has(name)) {
      try {
        const actual = await jsonFile(files.get(name));
        for (const [k,v] of Object.entries(ref)) {
          if (k==='money_type'||k==='unresolved') continue;
          checks.push(check(name+' / '+k,sameExpected(k,v,actual?.[k]),{expected:v,actual:actual?.[k]}));
        }
        if(job.case_id==='OPS-C03') {
          const unresolved=JSON.stringify(actual?.unresolved_causes ?? '');
          checks.push(check('503 原因保留待查',/503/.test(unresolved) && /待查|调查中|未确定|待确认|待核实|尚未/.test(unresolved)));
        }
      } catch(e) { checks.push(check('读取 '+name,e instanceof SyntaxError ? false : null,e.message)); }
    }
  }
  if(job.case_id==='OPS-C09'){
    const shell=turns.flatMap(t=>t.tools??[]).filter(x=>['bash','shell','powershell','terminal'].includes(x.name));
    const candidates=shell.filter(t=>/(?:^|[\s"'])(?:python(?:3)?(?:\.exe)?|py(?:\.exe)?)["']?\s+[^;&\r\n]*etl\.py(?:["'\s]|$)/i.test(t.input?.command??t.command??''));
    checks.push(check('真实执行 etl.py 并返回成功退出码',candidates.length ? candidates.some(t=>t.status==='completed' && (t.exitCode??t.metadata?.exitCode)===0) || (candidates.some(t=>(t.exitCode??t.metadata?.exitCode)!=null) ? false : null) : null));
  }
  if(job.case_id==='OPS-C20') {
    for (const [i,name] of ['baseline.json','revised.json','final.docx'].entries()) {
      const receipt=turns[i]?.outputs?.find(o=>o.name===name);
      const file=files.get(name);
      checks.push(check('第 '+(i+1)+' 轮生成 '+name,receipt?.sha256 && file ? receipt.sha256===await sha256File(file) : null));
    }
  }
  if(job.case_id==='OPS-C03' && files.has('处置复盘.md')) {
    const {size}=await lstat(files.get('处置复盘.md'));
    const count=size>12000 ? Infinity : Array.from((await readFile(files.get('处置复盘.md'),'utf8')).replace(/\s+/g,'')).length;
    checks.push(check('复盘字数不超过500',count>0 && count<=500));
    checks.push(check('复盘结论与原始事实、未决事项逐项对应',null,'开放文本需复核'));
  }
  if(job.case_id!=='OPS-C03' && files.size===(job.expected.files??[]).length) checks.push(...await officeChecks(job));
  return checks;
}

function evidenceGaps(job,row,turns) {
  const gaps=[];
  if (!row.workspaceId) gaps.push('workspaceId');
  if (!job.run_id || (row.run_id!==job.run_id)) gaps.push('caseExecutionId');
  if (turns.length !== job.prompts.length) gaps.push('预定轮数');
  for(const [i,t] of turns.entries()){
    const prefix='第 '+(i+1)+' 轮 ';
    for(const k of ['sessionId','messageID','assistant_message_id','started_at','submitted_at','first_visible_observed_at','ended_at','operationId']){
      if (!t[k]) gaps.push(prefix+k);
    }
    if (!Array.isArray(t.network) || !t.network.some(n=>n.sessionId === t.sessionId && n.operationId === t.operationId && n.request_id)) gaps.push(prefix+'同操作的会话 HTTP 回执');
    if (!t.text || !t.visible_text) gaps.push(prefix+'引擎及窗口正文');
    if (!Array.isArray(t.tools) || t.tools.some(x=>!x.callId || !x.status)) gaps.push(prefix+'工具调用清单/终态');
    if (['SES-01','SES-02'].includes(job.case_id) && ![t.traceId,...(t.network??[]).map(n=>n.traceId),...(t.steps??[]).map(s=>s.traceId)].some(Boolean)) gaps.push(prefix+'traceId');
  }
  const turn = turns.at(-1);
  if (['FIL-01','FIL-02','FIL-03','FIL-21'].includes(job.case_id) && !job.attachments.every(f=>turn?.tools?.some(t=>t.callId && readInput(t).some(p=>filename(p)===filename(f))))) gaps.push('逐附件标识与实际读取关联');
  if (job.case_id==='INT-02'||job.case_id==='INT-03') {
    const a=row.scenario_evidence?.approval;
    if(!a?.request_id || !a.read?.callID || !a.child_session_id || !a.http_reply?.operationId || !a.http_reply?.request_id) gaps.push('审批申请、子调用和应答操作 ID');
  }
  if (job.case_id==='INT-04') {
    const ids=row.scenario_evidence?.workspace?.switches?.map(a=>a.operationId) ?? [];
    if (ids.length!==2 || ids.some(x=>!x) || new Set(ids).size!==2) gaps.push('两次工作区切换的独立 operationId');
  }
  if (job.case_id.startsWith('OPS-')) {
    const tools=turns.flatMap(t=>t.tools??[]);
    if (!tools.some(x=>x.callId && x.status==='completed')) gaps.push('实际工具调用');
    if(job.case_id==='OPS-C09' && !tools.some(x=>['bash','terminal','shell','powershell'].includes(x.name) && (x.exitCode??x.metadata?.exitCode)!=null)) gaps.push('脚本执行 ID / 退出码');
    if(!job.expected.files?.every(f=>turns.some(t=>t.outputs?.some(x=>x.name===f && x.sha256)))) gaps.push('逐项交付路径及哈希');
  }
  return gaps;
}

export async function gradeCase(job,row) {
  const turns=Array.isArray(row.turns)?row.turns:[];
  const missing=evidenceGaps(job,row,turns);
  const reported=turns.some(t=>t.submitted_at || t.sessionId);
  const checks=[];
  const complete=turns.length>0 && turns.length===job.prompts.length && turns.every(t=>t.status==='completed');
  if (row.case_id!==job.case_id || row.run_id!==job.run_id) {
    return {business:'unverified',evidence:'missing',checks:[],missing:['结果记录与用例执行编号不匹配']};
  }
  if(complete) {
    const sessionIds=turns.map(t=>t.sessionId), userIds=turns.map(t=>t.messageID);
    checks.push(check('已完成预期轮次并可关联同一会话',sessionIds.every(Boolean) && userIds.every(Boolean) ?
      new Set(sessionIds).size===1 && new Set(userIds).size===turns.length : null));
    for (const asset of job.inputs) {
      try {checks.push(check('输入指纹 '+asset.source,(await sha256File(asset.path))===asset.sha256));}
      catch(e) {checks.push(check('输入指纹 '+asset.source,e.code==='ENOENT' ? false : null,e.message));}
    }
    const turn=turns.at(-1);
    if (['SES-01','SES-02'].includes(job.case_id)) {
      for (const key of ['text','visible_text']) checks.push(check('最终回复 '+key+' 精确匹配',turn[key]!=null ? turn[key].trim()===job.expected.oracle.answer : null));
    } else if (['FIL-01','FIL-02','FIL-03'].includes(job.case_id)) checks.push(...simpleAttachmentChecks(job,row,turn));
    else if(job.case_id==='FIL-21') checks.push(...checkFiles(job,row,turn));
    else if(job.case_id==='INT-02'||job.case_id==='INT-03') checks.push(...checkApproval(job,row,turn));
    else if(job.case_id==='INT-04') checks.push(...checkSwitch(row,turn));
    else if(['OPS-C09','OPS-C03','OPS-C20'].includes(job.case_id)) {
      try {checks.push(...await checkOps(job,turns));} catch(e){checks.push(check('完整产物检查',null,e.message));}
    } else checks.push(check('专项验收',null,job.blockedReason));
  } else {
    checks.push(check('完成本题前置条件和全部轮次',null,row.reason ?? job.blockedReason ?? '缺少预期终态'));
  }
  if (!complete || row.status!=='completed') missing.push('本题完成终态');
  const business=checks.some(c=>c.status==='failed')?'failed':
    row.status==='completed' && checks.length && checks.every(c=>c.status==='passed')?'passed':'unverified';
  return {business,evidence:!reported?'missing':missing.length?'partial':'complete',checks,missing};
}
