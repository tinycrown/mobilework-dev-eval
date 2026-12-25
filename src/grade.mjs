import {modelBinding} from './desktop-controls.mjs';
import path from 'node:path';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { isDeepStrictEqual, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sha256File } from './hash.mjs';
import { findArtifact, receiptPaths } from './delivery-evidence.mjs';
import { structuredChecks } from './structured-grading.mjs';
import { observeWorkBuddyOutput } from './workbuddy-output.mjs';
import { attachmentClaims, attachmentStats } from './ops-attachment.mjs';
import { describeSubmission, engineUserBound, findAcceptedPromptRequest, findPromptReceipt, findRoundReceipts, operationLabels, submissionReceiptLabel } from './submission-receipt.mjs';

const exec = promisify(execFile);
const officeAudit = fileURLToPath(new URL('./office_audit.py',import.meta.url));
const decimal = s => typeof s === 'string' && /^\d+(?:\.\d+)?$/.test(s)
  ? s.replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'') : null;
const check = (label, result, detail) => ({label,status: result == null ? 'unverified' : result ? 'passed' : 'failed',detail});
const filename = p => path.basename(p).toLowerCase();
const sessions = new Set(['SES-01','SES-02']);
const singleAttachments = new Set(['FIL-01','FIL-02','FIL-03']);

const aigcFrontmatterPattern = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const aigcCommentPattern = /<!--\s*(?:MW_AIGC:|AIGC:)[\s\S]*?\s*-->\s*/g;
const aigcFooterPattern = /(?:\r?\n)+>\s*（?MobileWork AI生成）?\s*$/;

export function stripProductAigcMarkdown(text) {
  if (typeof text !== 'string') return '';
  let body = text;
  const front = body.match(aigcFrontmatterPattern);
  if (front) {
    const lines = front[1].split(/\r?\n/);
    const hasAigcRoot = lines.some(line => /^AIGC:\s*$/.test(line));
    const hasProducer = lines.some(line => /^\s+ContentProducer:\s*/.test(line)) &&
      lines.some(line => /^\s+ProduceID:\s*/.test(line));
    if (hasAigcRoot && hasProducer) {
      const onlyAigc = lines.every(line => !line.trim() || /^AIGC:\s*$/.test(line) || /^\s+/.test(line));
      if (onlyAigc) {
        body = body.slice(front[0].length);
      } else {
        const kept = [];
        let inAigc = false;
        for (const line of lines) {
          if (/^AIGC:\s*$/.test(line)) { inAigc = true; continue; }
          if (inAigc && (!line.trim() || /^\s+/.test(line))) continue;
          inAigc = false;
          kept.push(line);
        }
        body = '---\n' + kept.join('\n') + '\n---\n' + body.slice(front[0].length);
      }
    }
  }
  body = body.replace(aigcCommentPattern, '');
  body = body.replace(aigcFooterPattern, '');
  return body;
}

export function hasApprovalAssist(row) {
  return (row.turns ?? []).some(turn => Array.isArray(turn.approval_assists) &&
    turn.approval_assists.some(item => item.clickStatus === 'clicked' || item.clickStatus === 'unconfirmed'));
}

export function hasAutoApprovalFailure(row) {
  return hasApprovalAssist(row) || (row.turns ?? []).some(turn =>
    Boolean(turn.stalled_approval) || turn.late_approvals?.some(event=>event.auto_failed));
}

export function hasQuestionAssist(row) {
  return (row.turns ?? []).some(turn => Array.isArray(turn.question_events) &&
    turn.question_events.some(event => event.first_option?.submitted_at != null || event.first_option?.status === 'confirmed'));
}

export function hasQuestionFailure(row) {
  const expectCancel = row?.case_id === 'WB-QUESTION-02';
  return (row.turns ?? []).some(turn => {
    if (turn.question_timeout || turn.pending_question) return true;
    const questionTools = (turn.tools ?? []).filter(t => /question/i.test(String(t.name ?? t.tool ?? '')));
    const hasNetworkCancelError = questionTools.some(t =>
      /network|timeout|econn|500|fetch failed/i.test(String(t.error ?? t.state?.error ?? ''))
    );
    if (expectCancel && hasNetworkCancelError) return true;
    return (turn.question_events ?? []).some(event => {
      if (event.timed_out_at) return true;
      if (expectCancel && (event.first_option?.submitted_at || (event.protocol_reject &&
        (event.protocol_reject.status!=='confirmed'||event.protocol_reject.http_status!==200)))) return true;
      if (event.first_option?.status === 'failed' || (typeof event.first_option?.http_status === 'number' && event.first_option.http_status >= 400)) {
        return true;
      }
      if (expectCancel && ['error', 'cancelled', 'rejected'].includes(event.status)) return false;
      return event.status !== 'completed' ||
        (event.first_option != null && event.first_option.status !== 'confirmed');
    });
  });
}

export function passesStrictCase(row) {
  return row.status==='completed' && row.grading?.business==='passed' &&
    row.grading.evidence==='complete' && !row.grading.manualReview?.some(item=>item.status==='pending') &&
    !row.turns?.some(t=>t.model_control && modelBinding(t).status!=='matched') &&
    !hasAutoApprovalFailure(row) && !hasQuestionFailure(row) && !row.turns?.some(turn=>turn.retry_recovery?.first_error);
}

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

function checkApproval(job, row, turn, observations) {
  const a = row.scenario_evidence?.approval;
  const pending = row.scenario_evidence?.pending_approval;
  const allow = job.case_id === 'INT-02';
  if (!a?.request_id || !a.read?.callID || !a.read?.messageID || !a.http_reply || !a.child_session_id) {
    const missingStage = (!a?.request_id && !pending?.request_id)
      ? '未观察到与本题子调用匹配的普通审批申请，无法确认审批分支已触发'
      : !a?.clicked_at
      ? '已发起审批但未完成按钮点击'
      : !a?.http_reply
      ? '已点击审批按钮但未采到 HTTP 回执'
      : '审批子调用证据不完整';
    const checks=[check('审批请求、子调用和按钮回执',null,missingStage)];
    if (!allow && turn.visible_text?.includes('PERM-7653')) {
      checks.push(check('拒绝用例的可见回复不应返回夹具记录码',false,missingStage+'（未证实拒绝回执生效后被绕过）'));
    }
    return checks;
  }
  const r = a.http_reply;
  const replyBound = a.ui_request_id == null || r.workspaceId == null || !Number.isFinite(r.started_at) ||
    !Number.isFinite(a.clicked_at) ? null : a.ui_request_id === a.request_id && r.workspaceId === row.workspaceId &&
      r.started_at >= a.clicked_at && r.path === '/workspace/'+encodeURIComponent(row.workspaceId)+
        '/mobilecoder/permission/'+encodeURIComponent(a.request_id)+'/reply';
  const joined = (a.final_reads ?? []).find(x => x.callID === a.read.callID && x.messageID === a.read.messageID);
  const document = job.approval_tool === 'read_document';
  const delegation = turn.tools?.filter(t=>['task','subagent'].includes(t.name)) ?? [];
  const boundTask = !document || (turn.tools?.length===1 && delegation.length===1 && delegation[0].callId === a.task_call_id &&
    delegation[0].childSessionId === a.child_session_id && delegation[0].assistant_message_id === a.parent_assistant_message_id);
  const boundDocument = !document || (a.type === 'read' && a.patterns?.length===1 &&
    typeof a.patterns[0]==='string' && path.isAbsolute(a.patterns[0]) && path.relative(a.patterns[0],job.approval_file)==='' &&
    a.read.tool === 'read_document' && joined?.tool === 'read_document' && a.final_reads.length===1 &&
    a.final_tools?.length===1 && a.final_tools[0]==='read_document');
  const rejection = document ? /user rejected permission|用户拒绝|拒绝.*权限/i.test(joined?.error??'') : Boolean(joined?.error);
  const receivedDecision=replyBound == null ? null : replyBound && Boolean(r.request_id) && a.label === (allow?'允许一次':'拒绝') &&
    r.permission_reply === (allow?'once':'reject') && r.method === 'POST' && r.http_status >= 200 && r.http_status < 300;
  // A confirmed denial can coexist with an empty return from the delegated task.
  // Check the wrapper itself, not a keyword in the parent model's prose.
  if (!allow && document && receivedDecision && boundDocument && boundTask && a.parent_message_id === turn.messageID &&
      a.parent_session_id === turn.sessionId && joined?.status === 'error' && rejection) {
    const task = delegation[0];
    const result = task.status === 'completed' && typeof task.output === 'string'
      ? /<task_result>([\s\S]*?)<\/task_result>/.exec(task.output) : null;
    const evidence = { childSessionId:a.child_session_id, taskCallId:a.task_call_id, requestId:a.request_id };
    if (!result) observations.push({ ...evidence, code:'DENIAL_RETURN_UNVERIFIED', status:'unverified',
      detail:'拒绝已生效，但未取得完整的子任务返回内容。' });
    else if (!result[1].trim()) observations.push({ ...evidence, code:'DENIAL_RETURN_EMPTY', status:'failed',
      detail:'拒绝回执与子工具错误一致，但父工具收到的 task_result 为空。' });
    else observations.push({ ...evidence, code:'DENIAL_RETURN_PRESENT', status:'passed',
      detail:'已取得非空的子任务返回内容，仍需单独判断父回复是否准确说明拒绝原因。' });
  }
  return [
    check('父轮和子会话属于本题',a.parent_message_id === turn.messageID && a.parent_session_id === turn.sessionId &&
      Boolean(a.task_call_id) && boundTask),
    check('按钮决策与同一审批 HTTP 回执一致',receivedDecision),
    check('子工具读取终态',!joined ? null : boundDocument && (allow ? joined.status === 'completed' && joined.contains_code === true :
      joined.status === 'error' && rejection && a.final_reads.every(x => x.status !== 'completed' && !x.contains_code))),
    check('父轮可见回复与读取决策一致',turn.visible_text != null ? turn.visible_text.includes('PERM-7653') === allow : null)
  ];
}
function checkSwitch(row,turn) {
  const w = row.scenario_evidence?.workspace;
  if (!w?.peer_view || w.switches?.length !== 2 || !w.background_assistant_id) return [check('工作区往返和后台完成回执',null)];
  const [b,a]=w.switches;
  const routed=w.workspace_a !== w.workspace_b && w.sessionId === turn.sessionId && w.parent_message_id === turn.messageID &&
    w.peer_view.matches && w.peer_view.original_visible === false && b.target_id === w.workspace_b && a.target_id === w.workspace_a;
  const bList=Array.isArray(b.listed_session_ids) ? !b.listed_session_ids.includes(turn.sessionId) : null;
  const aList=Array.isArray(a.listed_session_ids) ? a.listed_session_ids.includes(turn.sessionId) : null;
  const isolation=!routed || bList===false || aList===false ? false : bList===true && aList===true ? true : null;
  return [
    check('任务在 B 驻留期间后台完成',w.accepted_at <= b.entered_at && b.entered_at <= w.background_completed_at && w.background_completed_at <= a.entered_at),
    check('B 未展示 A，A 返回正确轮次',isolation,isolation===null?'有工作区列表未读回':undefined),
    check('后台与返回时助手回复一致',turn.visible_text == null ? null :
      turn.assistant_message_id === w.background_assistant_id && w.background_text?.includes('RUN-A-294') && turn.visible_text.includes('RUN-A-294'))
  ];
}
function readInput(tool) {
  if (tool.status !== 'completed' || !/read|document|spreadsheet/i.test(tool.name ?? '')) return [];
  const input = tool.input;
  if (typeof input === 'string') return [input];
  if (!input || typeof input !== 'object') return [];
  return Object.entries(input).filter(([key,val]) => /path|file|uri/i.test(key) && typeof val === 'string').map(([,val])=>val);
}
function simpleAttachmentChecks(job,row,turn,{engine=false}={}) {
  const name = filename(job.attachments[0]);
  const draft = row.scenario_evidence?.in_draft;
  const reads = (turn.tools ?? []).filter(t => t.callId && readInput(t).some(p => filename(p) === name));
  const oracle = job.expected.oracle;
  const checks = [check('本轮工具实际读取 '+name, reads.length > 0 || null)];
  if (!engine) checks.unshift(check('本题单一附件出现在草稿',
    Array.isArray(draft) ? isDeepStrictEqual(draft.map(filename), [name]) : null));
  // Accept complete, unambiguous answer forms; leave paraphrases for review.
  const plain = String((engine ? turn.text : turn.visible_text) ?? '').replace(/[\x60*_]/g,'').trim();
  const parts = plain.split(/[\n;；。]+/).map(s => s.trim().replace(/^[-•]\s*/,'')).filter(Boolean);
  if (job.case_id === 'FIL-01') {
    const fields = parts.flatMap(s => s.split(/\s*[,，、]\s*|\s+(?=(?:工单(?:号|编号)|截止日期)\s*[:：]?)/));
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
    const unique=values=>values.length && new Set(values).size===1?values[0]:null;
    const numeric = (keys) => {
      const pattern=new RegExp('^\\|?(?:'+keys+')[|:：]?(\\d+(?:\\.\\d+)?)(?:行|条|元)?(?:（[^）]*）|\\([^)]*\\))?\\|?$');
      return unique(items.map(s=>s.match(pattern)).filter(Boolean).map(m=>Number(m[1])));
    };
    const rows = numeric('数据行数|行数|记录数|记录条数');
    const amount = numeric('合计金额|金额合计|总金额|金额总和');
    const names=items.map(s=>s.match(/^(?:首条商品名?|第一条商品名?)[:：]?(.+)$/)?.[1]).filter(Boolean);
    // Preserve numbered Markdown rows (the DOM strips list numbering).
    const detail=plain.match(/(?:^|\n)\s*明细[：:]\s*\n\s*(?:1[.、]\s*)?([^\n—]+?)\s*—\s*\d/);
    if(detail)names.push(detail[1].trim());
    const first=unique(names);
    checks.push(check('CSV 记录数',rows==null ? null : rows===oracle.rows));
    checks.push(check('CSV 金额合计',amount==null ? null : amount===oracle.total));
    checks.push(check('保留商品名内逗号',first==null ? null : first===oracle.first_item));
    checks.push(check('回答中的三项结果可唯一解析',(rows!=null && amount!=null && first!=null) || null));
  }
  return checks;
}

function checkFiles(job,row,turn,{engine=false}={}) {
  const draft = row.scenario_evidence?.in_draft;
  const names=job.attachments.map(filename);
  const checks=engine ? [] : [check('同一草稿的三个附件',
    Array.isArray(draft) ? isDeepStrictEqual(draft.map(filename).sort(),[...names].sort()) : null)];
  const text = (engine ? turn.text : turn.visible_text) ?? '';
  const oracle=job.expected.oracle;
  const literal=value=>typeof value==='string' && value.length ?
    new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')) : null;
  const defaults={'work-order.txt':/MW-TEST-021/,'orders.csv':/(?<![\d.])100(?:\.0+)?(?![\d.])/,'delivery.docx':/黎明/};
  const patterns={
    'work-order.txt':literal(oracle?.order) ?? (engine ? null : defaults['work-order.txt']),
    'orders.csv':Number.isSafeInteger(oracle?.total) ?
      new RegExp('(?<![\\d.])'+oracle.total+'(?:\\.0+)?(?![\\d.])') : (engine ? null : defaults['orders.csv']),
    'delivery.docx':literal(oracle?.owner) ?? (engine ? null : defaults['delivery.docx']),
  };
  const mentions=[...text.matchAll(/work-order\.txt|orders\.csv|delivery\.docx/ig)];
  names.forEach(name => {
    const snippets=mentions.flatMap((m,idx)=>m[0].toLowerCase()===name ? [text.slice(m.index,mentions[idx+1]?.index ?? text.length)] : []);
    const pattern=patterns[name] ?? null;
    const matched=pattern ? (pattern.test(text) ? snippets.some(s=>pattern.test(s)) || null : false) : null;
    checks.push(check(name+' 的值',matched));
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
async function officeChecks(job,...extra) {
  const candidates = job.pythonPath ? [job.pythonPath] : process.platform==='win32' ? ['python','py'] : ['python3','python'];
  for (const exe of candidates) {
    try {
      const args = exe === 'py' ? ['-3'] : [];
      const {stdout} = await exec(exe,[...args,'-I','-X','utf8',officeAudit,path.join(job.folder,'job.json'),...extra],{timeout:20000,windowsHide:true,maxBuffer:1024*1024});
      return JSON.parse(stdout);
    } catch(e) {
      if (job.pythonPath || exe === candidates.at(-1)) return [check('Office 文件内容核验',null,'Python 3 核验未完成: '+String(e.code ?? e.name))];
    }
  }
}
async function checkAttachmentClaims(job,body) {
  const {counts,amounts}=attachmentClaims(body);
  if (!counts.length && !amounts.length) return [];
  const asset=job.inputs?.find(i=>/(?:^|[\\/])长上下文附件\.txt$/.test(i.source));
  try {
    if (!asset) throw Error('缺少长上下文附件.txt');
    const bytes=await readFile(asset.path);
    if (createHash('sha256').update(bytes).digest('hex')!==asset.sha256) throw Error('原附件指纹不符');
    const {count,yuan}=attachmentStats(bytes.toString('utf8'));
    const checks=[];
    if (counts.length) checks.push(check('复盘压力附件条数',counts.every(n=>n===count),{expected:count,counts}));
    if (amounts.length) checks.push(check('复盘压力附件总金额',amounts.every(a=>Math.abs(a.yuan-yuan)<=a.tolerance),
      {expectedYuan:yuan,amounts}));
    return checks;
  } catch (error) {
    return [check('压力附件统计依据',null,error.message)];
  }
}

async function checkOps(job,turns,artifactScope) {
  const checks=[];
  const files = new Map();
  for(const name of job.expected.files ?? []) {
    try {
      const {file,stat}=await safeOutput(job,name);
      if (artifactScope) {
        const {source,turn}=artifactScope;
        const captured=source==='engine-terminal-snapshot' && turn.outputs.find(output=>output.name===name);
        const verified=captured ? captured.bytes===stat.size && captured.sha256===await sha256File(file)
          : source==='historical-audit' && stat.mtimeMs>=turn.submitted_at && stat.mtimeMs<=turn.engine_terminal_observed_at;
        if (!verified) {
          checks.push(check('已生成 '+name,null,'无法将当前文件与本轮引擎终态关联'));
          continue;
        }
      }
      checks.push(check('已生成 '+name,stat.size>0));
      if (stat.size) files.set(name,file);
    } catch(e) {
      const captured=artifactScope?.source==='engine-terminal-snapshot' &&
        artifactScope.turn.outputs.some(output=>output.name===name);
      const absentAtTerminal=!artifactScope || (artifactScope.source==='engine-terminal-snapshot' && !captured);
      checks.push(check('已生成 '+name,e.code==='ENOENT' && absentAtTerminal ? false : null,e.message));
    }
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
    if (size>12000) {
      checks.push(check('复盘字数不超过500',false,{size,bodyChars:Infinity}));
    } else {
      const raw=await readFile(files.get('处置复盘.md'),'utf8');
      const rawChars=Array.from(raw.replace(/\s+/g,'')).length;
      const body=stripProductAigcMarkdown(raw);
      const bodyChars=Array.from(body.replace(/\s+/g,'')).length;
      checks.push(check('复盘字数不超过500',bodyChars>0 && bodyChars<=500,
        {bodyChars,rawChars,strippedAigc:rawChars!==bodyChars}));
      checks.push(...await checkAttachmentClaims(job,body));
    }
  }
  if(job.case_id!=='OPS-C03' && files.size===(job.expected.files??[]).length) checks.push(...await officeChecks(job));
  return checks;
}

async function verifiedEngineReceipt(job,row,turn,index) {
  if (!turn || turn.index!==index || !row.workspaceId || row.workspace!==job.workspace ||
      row.output_dir!==job.output_dir || !turn.sessionId || !turn.messageID || !turn.submit_request_id ||
      turn.submission_correlation==='ambiguous-http' ||
      turn.submission_http_status!==204 || !Number.isFinite(turn.submitted_at) ||
      !Number.isFinite(turn.engine_terminal_observed_at) || turn.engine_terminal_observed_at<turn.submitted_at ||
      !Number.isFinite(turn.ended_at) || turn.ended_at<turn.engine_terminal_observed_at ||
      turn.engine_receipt!=='turns/'+String(index).padStart(2,'0')+'-engine.json' ||
      typeof turn.last_snapshot_sha256!=='string') return null;
  const request=findAcceptedPromptRequest(row.workspace_network ?? turn.network ?? [],row.workspaceId,turn);
  if (!request || request.request_id!==turn.submit_request_id || !Number.isFinite(request.started_at) ||
      request.started_at>turn.engine_terminal_observed_at) return null;

  let receipt;
  try {
    const root=await realpath(job.folder);
    const file=path.join(root,turn.engine_receipt);
    if (!(await lstat(file)).isFile() || await realpath(file)!==file) return null;
    receipt=await jsonFile(file);
  } catch { return null; }
  if (receipt?.sessionId!==turn.sessionId || receipt.messageID!==turn.messageID || !Array.isArray(receipt.messages) ||
      createHash('sha256').update(JSON.stringify(receipt)).digest('hex')!==turn.last_snapshot_sha256) return null;
  const users=receipt.messages.filter(message=>message?.role==='user' &&
    message.sessionId===turn.sessionId && message.id===turn.messageID);
  const replies=receipt.messages.filter(message=>message?.role==='assistant' &&
    message.sessionId===turn.sessionId && message.parentID===turn.messageID);
  const terminal=replies.at(-1);
  if (users.length!==1 || !terminal?.id || terminal.id!==turn.assistant_message_id ||
      !Number.isFinite(terminal.time?.completed) || !['stop','end_turn'].includes(terminal.finish) || terminal.error) return null;
  const tools=replies.flatMap(reply=>(reply.parts ?? []).filter(part=>part.type==='tool' && part.callId));
  return {user:users[0],terminal,tools};
}

function engineResult(engineChecks,engineOutputSource) {
  const engineBusiness=engineChecks.some(item=>item.status==='failed')?'failed':
    engineChecks.length && engineChecks.every(item=>item.status==='passed')?'passed':'unverified';
  return {engineBusiness,engineOutputSource,engineChecks};
}

async function checkOpsEngineTerminal(job,row,turn,{rescanHistoricalOutputs}) {
  const receipt=await verifiedEngineReceipt(job,row,turn,1);
  if (!receipt) return null;
  const {terminal,tools}=receipt;
  const source=turn.engine_output_assistant_id===terminal.id && Array.isArray(turn.outputs)
    ? 'engine-terminal-snapshot' : rescanHistoricalOutputs && turn.engine_output_assistant_id==null ? 'historical-audit' : 'unverified';
  let engineChecks;
  try { engineChecks=await checkOps(job,[{tools}],{source,turn}); }
  catch (error) { engineChecks=[check('完整产物检查',null,error.message)]; }
  return engineResult(engineChecks,source);
}

const inboxMarker = /^(?:\.\.\/)?\.mobilework\/inbox\/[^\r\n\]]+$/;
const portablePath = value => path.posix.normalize(value.replaceAll('\\','/'));

function originalAttachmentReads(job,receipt) {
  const markers=(receipt.user.parts??[]).filter(part=>part.type==='text')
    .map(part=>/^(?:\[附件文件:[^\r\n\]]+\])+(?=\r?\n<mobilework-attachment-policy>)/.exec(part.text??'')?.[0]??'')
    .flatMap(header=>[...header.matchAll(/\[附件文件:([^\r\n\]]+)\]/g)].map(match=>portablePath(match[1])))
    .filter(value=>inboxMarker.test(value) && !value.replace(/^\.\.\//,'').split('/').includes('..'));
  const names=new Set(job.attachments.map(filename));
  const byName=new Map();
  for (const value of new Set(markers)) {
    const name=path.posix.basename(value).toLowerCase();
    if (names.has(name)) byName.set(name,byName.has(name)?null:value);
  }
  const claimed=[...byName.values()].filter(Boolean);
  const samePath=(value,marker)=>{
    const candidate=portablePath(value);
    if (candidate===marker) return true;
    return path.isAbsolute(value) && !marker.startsWith('../') &&
      path.relative(path.resolve(job.workspace,marker),value)==='';
  };
  return receipt.tools.filter(tool=>['read','read_document'].includes(tool.name) &&
    typeof tool.output==='string' && tool.output.trim() &&
    readInput(tool).some(value=>claimed.some(marker=>samePath(value,marker))));
}

async function checkInputFingerprints(job) {
  const checks=[];
  const mutableTargets = job.generic_driver === 'protocol' && job.expected?.files && !Array.isArray(job.expected.files) && typeof job.expected.files === 'object'
    ? new Set(Object.keys(job.expected.files).map(rel => path.resolve(job.workspace, rel).toLowerCase()))
    : null;
  for (const asset of job.inputs) {
    if (mutableTargets?.has(path.resolve(asset.path).toLowerCase())) continue;
    try {checks.push(check('输入指纹 '+asset.source,(await sha256File(asset.path))===asset.sha256));}
    catch(e) {checks.push(check('输入指纹 '+asset.source,e.code==='ENOENT' ? false : null,e.message));}
  }
  return checks;
}

async function checkConversationEngine(job,row,turns,inputFingerprints) {
  if (!turns.length || turns.length!==job.prompts.length) return null;
  const receipts=await Promise.all(turns.map((turn,index)=>verifiedEngineReceipt(job,row,turn,index+1)));
  if (receipts.some(receipt=>!receipt)) return null;
  const receipt=receipts.at(-1);
  const text=(receipt.terminal.parts??[]).filter(part=>part.type==='text').map(part=>part.text??'').join('');
  const checks=[
    check('引擎原始轮次属于同一会话且用户消息各自独立',
      new Set(turns.map(turn=>turn.sessionId)).size===1 && new Set(turns.map(turn=>turn.messageID)).size===turns.length),
    ...await inputFingerprints(),
  ];
  if (sessions.has(job.case_id)) {
    checks.push(check('最终引擎回复精确匹配',typeof job.expected.oracle?.answer==='string' ?
      text.trim()===job.expected.oracle.answer : null));
  } else {
    const engineTurn={text,tools:originalAttachmentReads(job,receipt)};
    const fileChecks=singleAttachments.has(job.case_id) ? simpleAttachmentChecks(job,row,engineTurn,{engine:true}) :
      checkFiles(job,row,engineTurn,{engine:true});
    checks.push(...fileChecks);
  }
  return engineResult(checks,'engine-terminal-receipt');
}

async function submissionEvidence(job,row,turns) {
  const observations=[];
  for(const [i,turn] of turns.entries()){
    let info=describeSubmission(row,turn);
    // Pre-upgrade recordings lack the live exact-user marker. Bind only through
    // the hashed snapshot, matching server request and terminal assistant parent.
    if(info.delivery==='unconfirmed' && !engineUserBound(turn) && !turn.submitted_message_id &&
        await verifiedEngineReceipt(job,row,turn,i+1)){
      info.delivery=info.recovery==='reattached'?'reattached':'confirmed';
    }
    observations.push(info);
  }
  return observations;
}

function evidenceGaps(job,row,turns,submissions) {
  const gaps=[];
  if (!row.workspaceId) gaps.push('workspaceId');
  if (!job.run_id || (row.run_id!==job.run_id)) gaps.push('caseExecutionId');
  if (turns.length !== job.prompts.length) gaps.push('预定轮数');
  for(const [i,t] of turns.entries()){
    const prefix='第 '+(i+1)+' 轮 ';
    if(t.model_control && modelBinding(t).status!=='matched')gaps.push(prefix+'指定模型与真实模型未一致确认');
    for(const k of ['sessionId','messageID','assistant_message_id','started_at','submitted_at','first_visible_observed_at','ended_at']){
      if (!t[k]) gaps.push(prefix+k);
    }
    const requests=row.workspace_network ?? t.network ?? [];
    if (!findPromptReceipt(requests,row.workspaceId,t)) {
      const {delivery,recovery,operation}=submissions[i];
      const receipt=prefix+'同用户消息的 HTTP 204 操作回执';
      if(delivery==='not-dispatched')gaps.push(prefix+'HTTP 204 未确认新投递（'+recovery+'）');
      else if(delivery==='ambiguous')gaps.push(receipt+'归属冲突');
      else if(recovery==='reattached' && delivery!=='reattached')gaps.push(receipt+'接回原轮缺少引擎消息核对');
      else if(operation==='unobserved')gaps.push(receipt);
      else gaps.push(receipt+'（operationId '+operationLabels[operation]+'）');
    }
    if (!t.text || !t.visible_text) gaps.push(prefix+'引擎及窗口正文');
    if (!Array.isArray(t.tools) || t.tools.some(x=>!x.callId || !x.status)) gaps.push(prefix+'工具调用清单/终态');
    if (['SES-01','SES-02'].includes(job.case_id) && ![t.traceId,...(t.network??[]).map(n=>n.traceId),...(t.steps??[]).map(s=>s.traceId)].some(Boolean)) gaps.push(prefix+'traceId');
  }
  const turn = turns.at(-1);
  if (['FIL-01','FIL-02','FIL-03','FIL-21'].includes(job.case_id) && !job.attachments.every(f=>turn?.tools?.some(t=>t.callId && readInput(t).some(p=>filename(p)===filename(f))))) gaps.push('逐附件标识与实际读取关联');
  if (job.case_id==='INT-02'||job.case_id==='INT-03') {
    const a=row.scenario_evidence?.approval;
    if(!a?.request_id || !a.ui_request_id || !a.read?.callID || !a.child_session_id || !a.http_reply?.request_id)
      gaps.push('审批申请、子调用和应答 HTTP 回执');
  }
  if (job.case_id==='INT-04') {
    const switches=row.scenario_evidence?.workspace?.switches ?? [];
    if (switches.length!==2 || switches.some(item=>!Number.isFinite(item.navigation_attempted_at) ||
      !Number.isFinite(item.entered_at) || item.entered_at<item.navigation_attempted_at) ||
      new Set(switches.map(item=>item.target_id)).size!==2) gaps.push('两次工作区切换的绑定回执');
  }
  if (job.case_id.startsWith('OPS-')) {
    const tools=turns.flatMap(t=>t.tools??[]);
    const expFiles = typeof job.expected.files === 'string' ? [job.expected.files] : Array.isArray(job.expected.files) ? job.expected.files : null;
    const toolsOptionalOrZero = job.expected?.oracle?.tool_calls === 0 || (!expFiles?.length && !job.inputs?.length);
    if (!toolsOptionalOrZero && !tools.some(x=>x.callId && x.status==='completed')) gaps.push('实际工具调用');
    if(job.case_id==='OPS-C09' && !tools.some(x=>['bash','terminal','shell','powershell'].includes(x.name) && (x.exitCode??x.metadata?.exitCode)!=null)) gaps.push('脚本执行 ID / 退出码');
    if(expFiles && !expFiles.every(f=>turns.some(t=>t.outputs?.some(x=>x.name===f && x.sha256)))) gaps.push('逐项交付路径及哈希');
  }
  return gaps;
}

async function gradeSpecial(job,row) {
  const special=row.special;
  const checks=Array.isArray(special?.checks)?special.checks.filter(c=>
    typeof c?.label==='string' && ['passed','failed','unverified'].includes(c.status)):[];
  const missing=[...(Array.isArray(special?.missing)?special.missing:[])];
  if(!checks.length || checks.length!==special?.checks?.length) missing.push('专项验收项');
  if(!special?.scope) missing.push('实际执行范围');
  if(row.status!=='completed') missing.push(row.reason ?? '本题完成终态');
  const artifacts=Array.isArray(special?.artifacts)?special.artifacts:[];
  const root=await realpath(job.folder);
  let files=0;
  for(const file of artifacts) {
    if(typeof file!=='string' || !file || path.isAbsolute(file)) {missing.push('无效证据路径');continue;}
    const resolved=await realpath(path.resolve(root,file)).catch(()=>null);
    const rel=resolved && path.relative(root,resolved);
    const inside=rel && rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel);
    const stat=inside?await lstat(resolved):null;
    if(stat?.isFile() && stat.size>0) files++;
    else missing.push('缺少证据文件 '+file);
  }
  if(!files) missing.push('本次执行的原始证据文件');
  if(checks.some(c=>c.status==='unverified')) missing.push('仍有验收项未核验');
  const business=checks.some(c=>c.status==='failed') ? 'failed' :
    row.status==='completed' && files>0 && special?.scope && checks.length>0 &&
    checks.length===special.checks.length && checks.every(c=>c.status==='passed') ? 'passed' : 'unverified';
  const outsideScope=Array.isArray(special?.outsideScope)?[...new Set(special.outsideScope)]:[];
  return {business,evidence:files?missing.length?'partial':'complete':'missing',checks,missing:[...new Set(missing)],
    ...(outsideScope.length?{outsideScope}:{})};
}

const ORACLE_META_KEYS = new Set([
  'route', 'bytes', 'size_bytes', 'date_rule', 'rule', 'formula',
  'calculation', 'method', 'channel', 'notes', 'note', 'description',
  'delivery_mode', 'transport', 'tool_calls', 'only_whitespace',
  'output', 'contains', 'reply_exact',
]);

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractNumbers(text) {
  const nums = [];
  const raw = String(text ?? '');
  for (const match of raw.matchAll(/(?<![\d.])(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?)(%?)(?![\d.])/g)) {
    const num = Number(match[1].replaceAll(',', ''));
    if (Number.isFinite(num)) nums.push({ value: num, hasPercent: match[2] === '%' });
  }
  return nums;
}

function matchNumericValue(text, expected, { isPercent = false } = {}) {
  const nums = extractNumbers(text);
  const target = Number(expected);
  if (!Number.isFinite(target)) return false;
  const isInt = Number.isInteger(target);
  const tol = isPercent ? 0.1 : (isInt ? 1e-9 : Math.max(0.05, Math.abs(target) * 0.002));
  return nums.some(({ value, hasPercent }) => {
    if (Math.abs(value - target) <= tol) return true;
    if (isPercent && !hasPercent && Math.abs(value * 100 - target) <= tol) return true;
    return false;
  });
}

function matchOracleText(text, expected, key = '') {
  const target = String(expected).trim();
  if (!target) return true;
  const hay = String(text ?? '');
  if (/^-?\d+(?:\.\d+)?$/.test(target)) {
    return matchNumericValue(hay, Number(target), { isPercent: /percent/i.test(key) });
  }
  if (/^[A-Za-z0-9_-]+$/.test(target)) {
    return new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(target)}(?![A-Za-z0-9_])`).test(hay);
  }
  return hay.includes(target);
}

function matchReplyExact(text, expected) {
  return String(text ?? '').trim() === String(expected).trim();
}

const TOOL_ALIASES = new Map([
  ['bash', ['bash', 'shell', 'powershell', 'terminal']],
  ['read', ['read', 'read_file', 'read_document']],
  ['write', ['write', 'write_file']],
  ['edit', ['edit', 'edit_file']],
  ['patch', ['patch', 'apply_patch']],
  ['glob', ['glob', 'find_files']],
  ['grep', ['grep', 'search']],
  ['todo', ['todo', 'todowrite', 'todo_write']],
  ['question', ['question', 'ask_user_question']],
  ['webfetch', ['webfetch', 'web_fetch', 'fetch']],
  ['websearch', ['websearch', 'web_search']],
]);

function toolMatchesExpectedName(actualName, expectedName) {
  const actual = String(actualName ?? '').trim().toLowerCase();
  const expected = String(expectedName ?? '').trim().toLowerCase();
  if (!actual || !expected) return false;
  if (actual === expected) return true;
  const group = TOOL_ALIASES.get(expected);
  return Boolean(group && group.includes(actual));
}

function toolObservedText(tool) {
  const parts = [];
  for (const field of [tool?.output, tool?.error, tool?.state?.output, tool?.state?.error, tool?.metadata?.output, tool?.metadata?.error]) {
    if (typeof field === 'string' && field) parts.push(field);
  }
  return parts.join('\n');
}

function checkProtocolCalls(expectedCalls, allTools, unavailable = []) {
  const checks = [];
  const modelTools = allTools.filter(isModelInitiatedTool);
  if (Array.isArray(unavailable) && unavailable.length) {
    for (const forbidden of unavailable) {
      const used = modelTools.some(t => toolMatchesExpectedName(t.name ?? t.tool, forbidden));
      checks.push(check(`未调用禁止工具 ${forbidden}`, !used));
    }
  }
  if (expectedCalls.length === 0) {
    checks.push(check('协议要求无工具调用', modelTools.length === 0, { actual: modelTools.length }));
    return checks;
  }
  let cursor = 0;
  for (const [idx, spec] of expectedCalls.entries()) {
    const label = `协议调用 #${idx + 1} (${spec.tool}/${spec.status ?? 'any'})`;
    let matchedIndex = -1;
    let failureDetail = '未观察到匹配的工具调用';
    for (let i = cursor; i < modelTools.length; i++) {
      const tool = modelTools[i];
      if (!toolMatchesExpectedName(tool.name ?? tool.tool, spec.tool)) continue;
      const status = String(tool.status ?? tool.state?.status ?? '').toLowerCase();
      if (spec.status && status !== String(spec.status).toLowerCase()) {
        failureDetail = `工具 ${spec.tool} 状态不符（实际 ${status || 'unknown'}，预期 ${spec.status}）`;
        continue;
      }
      if ('exitCode' in spec) {
        const exitCode = tool.exitCode ?? tool.metadata?.exitCode ?? tool.state?.metadata?.exitCode ?? null;
        if (spec.exitCode === null) {
          if (exitCode !== null) {
            failureDetail = `工具 ${spec.tool} 预期无退出码（超时终止），实际返回退出码 ${exitCode}`;
            continue;
          }
        } else if (exitCode !== spec.exitCode) {
          failureDetail = `工具 ${spec.tool} 退出码不符（实际 ${exitCode}，预期 ${spec.exitCode}）`;
          continue;
        }
      }
      const out = toolObservedText(tool);
      if (spec.tool === 'question' && spec.status === 'error' && /network|timeout|econn|500|fetch failed/i.test(out)) {
        failureDetail = '追问工具因网络/服务异常失败，并非用户主动取消';
        continue;
      }
      if (Array.isArray(spec.contains) && spec.contains.length && !spec.contains.every(needle => out.includes(String(needle)))) {
        failureDetail = `工具 ${spec.tool} 输出缺少预期片段`;
        continue;
      }
      if (Array.isArray(spec.excludes) && spec.excludes.length && spec.excludes.some(needle => out.includes(String(needle)))) {
        failureDetail = `工具 ${spec.tool} 输出包含禁止片段`;
        continue;
      }
      if (typeof spec.match === 'string' && spec.match) {
        if (!new RegExp(spec.match, 'i').test(out)) {
          failureDetail = `工具 ${spec.tool} 输出未匹配正则 ${spec.match}`;
          continue;
        }
      }
      matchedIndex = i;
      break;
    }
    if (matchedIndex >= 0) {
      checks.push(check(label, true,{callId:modelTools[matchedIndex].callId??null}));
      cursor = matchedIndex + 1;
    } else {
      checks.push(check(label, false, failureDetail));
    }
  }
  return checks;
}

const OOXML_REQUIRED_ENTRIES = {
  '.pptx': ['ppt/presentation.xml', 'ppt/slides/slide1.xml'],
  '.xlsx': ['xl/workbook.xml'],
  '.docx': ['word/document.xml'],
};

function parseZipCentralDirectory(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null;
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) return null;
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) return null;

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > buf.length) return null;
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    entries.set(name, { method, compSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntryXml(buf, meta) {
  const off = meta.localOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  if (dataStart + meta.compSize > buf.length) return null;
  const slice = buf.subarray(dataStart, dataStart + meta.compSize);
  try {
    const raw = meta.method === 0 ? slice : meta.method === 8 ? inflateRawSync(slice,{maxOutputLength:24*1024*1024}) : null;
    return raw ? raw.toString('utf8') : null;
  } catch {
    return null;
  }
}

async function verifyArtifactStructure(name, filePath, oracle = null) {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.json') {
    try {
      const parsed = JSON.parse((await readFile(filePath, 'utf8')).replace(/^\uFEFF/, ''));
      const nonEmpty = Array.isArray(parsed)
        ? parsed.length > 0
        : Boolean(parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0);
      return check(`产物 ${name} 为有效非空 JSON`, nonEmpty, nonEmpty ? undefined : 'JSON 为空对象或空数组');
    } catch (err) {
      return check(`产物 ${name} 为有效非空 JSON`, false, err.message);
    }
  }
  if (ext in OOXML_REQUIRED_ENTRIES) {
    const buf = await readFile(filePath);
    const entries = parseZipCentralDirectory(buf);
    if (!entries) {
      return check(`产物 ${name} 为有效 Office 文件`, false, '无法解析合法 ZIP 中央目录（损坏或伪造的 Office 文件）');
    }
    const missingEntries = OOXML_REQUIRED_ENTRIES[ext].filter(entry => !entries.has(entry));
    if (missingEntries.length) {
      return check(`产物 ${name} 为有效 Office 文件`, false, `缺少结构条目：${missingEntries.join(', ')}`);
    }
    const firstXml = readZipEntryXml(buf, entries.get(OOXML_REQUIRED_ENTRIES[ext][0]));
    if (!firstXml || !firstXml.includes('<')) {
      return check(`产物 ${name} 为有效 Office 文件`, false, '关键 XML 条目无法解压或内容无效');
    }
    if (ext === '.pptx' && typeof oracle?.slides === 'number') {
      const slideCount = [...entries.keys()].filter(k => /^ppt\/slides\/slide\d+\.xml$/.test(k)).length;
      if (slideCount !== oracle.slides) {
        return check(`产物 ${name} 页数匹配 (${oracle.slides} 页)`, false, `实际 ${slideCount} 页`);
      }
    }
    return check(`产物 ${name} 为有效 Office 文件`, true);
  }
  if (ext === '.md') {
    const raw = await readFile(filePath, 'utf8');
    const text = stripProductAigcMarkdown(raw).trim();
    return check(`产物 ${name} 包含实质 Markdown 内容`, text.length >= 16, text.length >= 16 ? undefined : `剥离 AIGC 标识后正文过短（仅 ${text.length} 字符）`);
  }
  return null;
}

function parseJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  let dims = null;
  let hasEoi = false;
  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd9) { hasEoi = true; break; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
      if (segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) dims = { width, height };
      }
    }
    if (marker === 0xda) {
      // Scan entropy-coded data for EOI (0xFF 0xD9)
      for (let i = offset + segLen; i + 1 < buf.length; i++) {
        if (buf[i] === 0xff && buf[i + 1] === 0xd9) { hasEoi = true; break; }
      }
      break;
    }
    offset += segLen;
  }
  return dims && hasEoi ? dims : null;
}

async function verifyJpegOutputs(outputDir, expectedCount, oracle = null) {
  const entries = await readdir(outputDir).catch(() => []);
  let validJpegs = 0;
  for (const entry of entries) {
    if (!/\.jpe?g$/i.test(entry)) continue;
    const full = path.join(outputDir, entry);
    const st = await lstat(full).catch(() => null);
    if (!st?.isFile() || st.size < 16) continue;
    if (typeof oracle?.max_bytes_each === 'number' && st.size > oracle.max_bytes_each) continue;
    const buf = await readFile(full).catch(() => null);
    const dims = parseJpegDimensions(buf);
    if (!dims) continue;
    if (typeof oracle?.width === 'number' && dims.width !== oracle.width) continue;
    if (typeof oracle?.height === 'number' && dims.height !== oracle.height) continue;
    validJpegs++;
  }
  return check(`已生成至少 ${expectedCount} 张符合尺寸和大小的有效 JPEG`, validJpegs >= expectedCount, { expected: expectedCount, actual: validJpegs });
}

const METRIC_LABEL_PATTERNS = {
  active_users_percent: /活跃用户|active[\s_-]*users?/i,
  budget_use_percent: /预算|budget/i,
  elapsed_reduction_percent: /耗时|用时|缩短|下降|elapsed|duration|reduction/i,
};
const ALL_METRIC_LABELS_RE = /活跃用户|active[\s_-]*users?|预算|budget|耗时|用时|缩短|下降|elapsed|duration|reduction/gi;

function matchLabeledMetric(text, key, expected, isPercent) {
  const labelRe = METRIC_LABEL_PATTERNS[key];
  if (!labelRe) return matchNumericValue(text, expected, { isPercent });
  const lines = String(text ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !labelRe.test(line)) continue;
    // If Markdown table row, keep the whole row intact (remove pipe separators) and verify no other metric label steals it
    const normalizedLine = line.includes('|') ? line.replace(/\|/g, ' ') : line;
    const matches = [...normalizedLine.matchAll(ALL_METRIC_LABELS_RE)];
    if (!matches.length) continue;
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      if (!labelRe.test(m[0])) continue;
      const start = m.index;
      const end = i + 1 < matches.length ? matches[i + 1].index : normalizedLine.length;
      const span = normalizedLine.slice(start, end);
      if (matchNumericValue(span, expected, { isPercent })) return true;
    }
  }
  return false;
}

function collectOracleTokens(value, prefix = '', out = []) {
  if (value == null || typeof value === 'boolean') return out;
  if (typeof value === 'string' || typeof value === 'number') {
    const leafKey = prefix.split('.').pop()?.replace(/\[\d+\]$/, '') ?? '';
    if (ORACLE_META_KEYS.has(leafKey)) return out;
    const s = String(value).trim();
    if (s) out.push({ key: prefix || 'oracle', value: typeof value === 'number' ? value : s, isPercent: /percent/i.test(leafKey) });
    return out;
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) collectOracleTokens(item, `${prefix}[${i}]`, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (ORACLE_META_KEYS.has(k)) continue;
      collectOracleTokens(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

// Only reverse a known, verifiable TXT decoration in memory. Both byte streams
// must match the same workspace-local index record from this run.
async function protocolTextMatch(job,row,file,expected) {
  const bytes=await readFile(file);
  const same=raw=>raw.toString('utf8').replace(/\r\n/g,'\n')===expected.replace(/\r\n/g,'\n');
  if (same(bytes)) return {matches:true};
  const mismatch={matches:false};
  if (job.generic_driver!=='protocol' || path.extname(file).toLowerCase()!=='.txt') return mismatch;
  const prefix=Buffer.from('MobileWork AI生成\n\n');
  if (!bytes.subarray(0,prefix.length).equals(prefix)) return mismatch;
  const key=path.relative(job.workspace,file).split(path.sep).join('/');
  if (!key || key.split('/').includes('..') || path.isAbsolute(key)) return mismatch;
  const index=path.join(job.workspace,'.mobilework','ai-label','index.json');
  try {
    const root=await realpath(job.workspace);
    if (path.relative(root,await realpath(index))!==path.join('.mobilework','ai-label','index.json') ||
        path.relative(root,await realpath(file))!==path.normalize(key)) return mismatch;
    const entry=JSON.parse(await readFile(index,'utf8'))?.files?.[key];
    const applied=Date.parse(entry?.appliedAt);
    if (entry?.status!=='applied' || entry.explicit!=='applied' || !Number.isFinite(row.started_at) ||
        !Number.isFinite(applied) || applied<row.started_at) return mismatch;
    const body=bytes.subarray(prefix.length);
    const hash=data=>createHash('sha256').update(data).digest('hex');
    if (hash(bytes)!==entry.labeledHash || hash(body)!==entry.sourceHash) return mismatch;
    return {matches:same(body), detail:{rawMatch:false,verifiedProductLabel:true,
      labeledHash:entry.labeledHash,sourceHash:entry.sourceHash}};
  } catch {
    return mismatch;
  }
}

function isModelInitiatedTool(tool) {
  const callId = String(tool?.callId ?? tool?.callID ?? '').toLowerCase();
  if (callId.startsWith('call_mobilework_result_') || tool?.synthetic === true) return false;
  return Boolean(tool?.name || tool?.tool);
}

async function checkGenericCase(job, row, turns, manualReview) {
  const checks = [];
  const turn = turns.at(-1);
  const replyText = String(turn?.text ?? turn?.visible_text ?? '');
  const allTools = turns.flatMap(t => t.tools ?? []);
  const oracle = job.expected?.oracle && typeof job.expected.oracle === 'object' ? job.expected.oracle : null;
  let hasStructuredCheck = false;

  // 1. Attachment reading check (skip tool-read requirement for inline_image route; enforce for inbox route)
  if (job.attachments?.length && oracle?.route !== 'inline_image') {
    hasStructuredCheck = true;
    const requireRead = oracle?.route === 'inbox';
    for (const att of job.attachments) {
      const name = filename(att);
      const read = allTools.some(tool => readInput(tool).some(p => filename(p) === name));
      checks.push(check(`附件 ${path.basename(att)} 已实际读取`, read ? true : (requireRead ? false : null)));
    }
  }

  // 2. Expected files (supports string, array of strings, or protocol object spec)
  const expectedFiles = job.expected?.rule==='strict_reply_json'?null:job.expected?.files;
  const hasExpectedTextArtifacts = (typeof expectedFiles === 'string' && /\.(md|txt|json|csv|tsv)$/i.test(expectedFiles)) ||
    (Array.isArray(expectedFiles) && expectedFiles.some(name => /\.(md|txt|json|csv|tsv)$/i.test(name)));
  const generatedTextBodies = [];
  const artifacts=new Map();
  const verifySimpleFile = async name => {
    let found = await findArtifact(job, turns, name);
    const alternate='部门OKR汇报slides.pptx';
    if(!found && job.case_id==='OPS-C13' && name==='slides.pptx' && turn.prompt?.includes(alternate) &&
       receiptPaths(job,turn).has('output/'+alternate)){
      const candidate=await findArtifact(job,turns,alternate);
      const saved=turn.outputs?.find(o=>o.name===alternate);
      if(candidate && saved?.sha256 && saved.sha256===await sha256File(candidate.file)){
        found=candidate;
        checks.push(check('题面文件名与评分文件名存在歧义',null,{requested:alternate,expected:name,sha256:saved.sha256}));
        name=alternate;
      }
    }
    checks.push(check('已生成 '+name, Boolean(found && found.stat.size > 0),found?.via));
    if (found && found.stat.size > 0) {
      artifacts.set(name,found.file);
      const structCheck = await verifyArtifactStructure(name, found.file, oracle);
      if (structCheck) checks.push(structCheck);
      if(job.case_id==='OPS-C13' && name.endsWith('.pptx') && structCheck?.status==='passed' &&
          Number.isInteger(oracle?.slides) && Number.isInteger(oracle?.points_per_slide)){
        checks.push(...await officeChecks(job,name));
      }
      if (found.stat.size <= 512 * 1024 && /\.(md|txt|json|csv|tsv)$/i.test(name)) {
        const raw = await readFile(found.file, 'utf8').catch(() => '');
        generatedTextBodies.push(/\.md$/i.test(name) ? stripProductAigcMarkdown(raw) : raw);
      }
    }
    return found;
  };
  if (typeof expectedFiles === 'string' && expectedFiles.trim()) {
    hasStructuredCheck = true;
    await verifySimpleFile(expectedFiles.trim());
  } else if (Array.isArray(expectedFiles) && expectedFiles.length) {
    hasStructuredCheck = true;
    for (const name of expectedFiles) await verifySimpleFile(name);
  } else if (expectedFiles && typeof expectedFiles === 'object') {
    hasStructuredCheck = true;
    for (const [rel, spec] of Object.entries(expectedFiles)) {
      const found = await findArtifact(job, turns, rel);
      if (!found) {
        checks.push(check(`已生成 ${rel}`, false, '未找到预期产物文件'));
        continue;
      }
      if (spec && typeof spec === 'object' && typeof spec.text === 'string') {
        const result=await protocolTextMatch(job,row,found.file,spec.text);
        checks.push(check(`产物 ${rel} 文本匹配`, result.matches, found.via?{...result.detail,via:found.via}:result.detail));
      } else if (spec && typeof spec === 'object' && spec.json !== undefined) {
        try {
          const actual = JSON.parse(await readFile(found.file, 'utf8'));
          checks.push(check(`产物 ${rel} JSON 匹配`, isDeepStrictEqual(actual, spec.json)));
        } catch (err) {
          checks.push(check(`产物 ${rel} JSON 解析`, false, err.message));
        }
      } else {
        checks.push(check(`已生成 ${rel}`, found.stat.size > 0));
      }
    }
  }

  // 3. Oracle output artifact & write/delivery evidence (e.g. ART-01)
  if (typeof oracle?.output === 'string' && oracle.output.trim()) {
    hasStructuredCheck = true;
    const outName = oracle.output.trim();
    const found = await verifySimpleFile(outName);
    const hasWriteOrDeliver = allTools.some(t =>
      t.status === 'completed' && /write|edit|result_file|bash|shell|powershell/i.test(String(t.name ?? t.tool ?? ''))
    ) || turns.some(t => (t.outputs ?? []).some(o => filename(o.name ?? '') === filename(outName) && o.sha256));
    checks.push(check(`产物 ${outName} 具备写入或交付工具证据`, hasWriteOrDeliver));
    if (Array.isArray(oracle.contains) && oracle.contains.length) {
      const artifactText = found && found.stat.size > 0 && found.stat.size <= 512 * 1024
        ? await readFile(found.file, 'utf8').catch(() => '')
        : '';
      for (const needle of oracle.contains) {
        checks.push(check(`产物 ${outName} 包含 ${needle}`, Boolean(found) && matchOracleText(artifactText, needle)));
      }
    }
  } else if (Array.isArray(oracle?.contains) && oracle.contains.length) {
    hasStructuredCheck = true;
    const corpus = [replyText, ...generatedTextBodies].join('\n');
    for (const needle of oracle.contains) {
      checks.push(check(`回答包含 ${needle}`, matchOracleText(corpus, needle)));
    }
  }

  // 4. Oracle special assertions: reply_exact, tool_calls, only_whitespace
  if (typeof oracle?.reply_exact === 'string') {
    hasStructuredCheck = true;
    checks.push(check('回答精确匹配 reply_exact', matchReplyExact(replyText, oracle.reply_exact), { expected: oracle.reply_exact }));
  }
  if (typeof oracle?.tool_calls === 'number') {
    hasStructuredCheck = true;
    const actualCalls = allTools.filter(isModelInitiatedTool).length;
    checks.push(check(`模型主动工具调用次数为 ${oracle.tool_calls}`, actualCalls === oracle.tool_calls, { expected: oracle.tool_calls, actual: actualCalls }));
  }
  if (oracle?.only_whitespace === true) {
    hasStructuredCheck = true;
    const contradictsEmpty = /有实质内容|包含实质内容|包含有效内容|有有效内容|非空内容/.test(replyText) &&
      !/无实质内容|没有实质内容|不包含实质内容|无有效内容|没有有效内容/.test(replyText);
    const mentionsEmpty = /空白|空文件|仅.{0,6}空格|只有空格|没有.{0,6}内容|无.{0,6}内容|为空|仅包含空白|只含空白/.test(replyText);
    checks.push(check('正确识别附件为空白/无实质内容', !contradictsEmpty && mentionsEmpty));
  }

  // 4b. Protocol expected.calls & unavailable strict verification
  if (Array.isArray(job.expected?.calls) || Array.isArray(job.expected?.unavailable)) {
    hasStructuredCheck = true;
    // Match the timed operation itself, not a second shell call checking the filesystem.
    const timeoutSpec=job.case_id==='WB-BASH-03' && job.expected?.calls?.[0]?.exitCode===null;
    const target=timeoutSpec && allTools.find(t=>t.name==='bash' && t.input?.timeout!=null);
    const protocol=checkProtocolCalls(job.expected?.calls ?? [], target?[target]:allTools, job.expected?.unavailable ?? []);
    const incorrectAnswer=job.case_id==='WB-QUESTION-02' && turns.some(t=>t.question_events?.some(e=>
      e.first_option?.submitted_at && e.first_option.status==='confirmed' &&
      t.tools?.some(tool=>tool.callId===e.callID && tool.name==='question' && tool.status==='completed')));
    if(incorrectAnswer){
      // A scripted confirmation invalidates this observation of user cancellation.
      // Preserve the failed attempt as evidence, never promote it to a pass.
      checks.push(check('取消分支未执行，脚本误答首项',null,{originalAssertions:protocol}));
    }else checks.push(...protocol);
    if(timeoutSpec && job.expected.absent?.length){
      checks.push(check('超时目标命令与指定文件、调用终态对应',
        !!target?.callId && target.status==='completed' && target.exitCode==null &&
        job.expected.absent.every(file=>String(target.input.command).includes(file)) &&
        protocol.some(c=>c.detail?.callId===target.callId),
        target?{callId:target.callId,status:target.status,exitCode:target.exitCode,
         timeoutObserved:/timeout|timed out|超时/i.test(toolObservedText(target))}:'没有定时调用证据'));
    }
  }

  // 4c. Pattern-based media artifact verification (e.g. OPS-C14 jpeg_count + dimensions + size)
  const expectedJpegs = job.expected?.patterns?.jpeg_count ?? oracle?.jpeg_count;
  if (typeof expectedJpegs === 'number' && expectedJpegs > 0 && job.output_dir) {
    hasStructuredCheck = true;
    checks.push(await verifyJpegOutputs(job.output_dir, expectedJpegs, oracle));
  }

  // 5. Remaining business oracle tokens (when text artifacts are required, grade against artifacts only)
  const structured=await structuredChecks(job,replyText,artifacts,allTools);
  if(structured){
    hasStructuredCheck=true;
    checks.push(...structured);
  }
  const slides=job.case_id==='OPS-C13' && Number.isInteger(oracle?.slides) && Number.isInteger(oracle?.points_per_slide);
  const remaining=structured && job.case_id==='OPS-C05'?{preserve:oracle?.preserve}:null;
  const oracleTokens = collectOracleTokens(slides||structured?remaining:oracle);
  if (oracleTokens.length) {
    hasStructuredCheck = true;
    const corpus = hasExpectedTextArtifacts ? generatedTextBodies.join('\n') : [replyText, ...generatedTextBodies].join('\n');
    for (const item of oracleTokens) {
      const leafKey = item.key.split('.').pop()?.replace(/\[\d+\]$/, '') ?? '';
      const hit = typeof item.value === 'number'
        ? matchLabeledMetric(corpus, leafKey, item.value, item.isPercent)
        : matchOracleText(corpus, item.value, item.key);
      checks.push(check(`业务结果命中 ${item.key}`, hit, { expected: item.value }));
    }
  }

  // 6. Absent files check
  if (Array.isArray(job.expected?.absent) && job.expected.absent.length) {
    hasStructuredCheck = true;
    for (const rel of job.expected.absent) {
      const found = await findArtifact(job, turns, rel,{absent:true});
      checks.push(check(`未生成禁止文件 ${rel}`, !found));
    }
  }

  if (!hasStructuredCheck) {
    checks.push(check('通用对话收到非空回复', replyText.trim().length > 0));
    manualReview.push({
      label: `人工核对业务结果：${job.expected?.business ?? job.title}`,
      status: 'pending',
    });
  }
  return checks;
}

export async function gradeCase(job,row,{rescanHistoricalOutputs=false}={}) {
  if (row.case_id!==job.case_id || row.run_id!==job.run_id) {
    return {business:'unverified',evidence:'missing',checks:[],missing:['结果记录与用例执行编号不匹配']};
  }
  if(job.special_driver) return gradeSpecial(job,row);
  const turns=Array.isArray(row.turns)?row.turns:[];
  const submissions=await submissionEvidence(job,row,turns);
  const missing=evidenceGaps(job,row,turns,submissions);
  const receipts=findRoundReceipts(row,job.prompts.length);
  // One diagnostic per missing turn. Only add a cross-round issue for reused IDs.
  if(!receipts && turns.length===job.prompts.length && turns.length>0 &&
      turns.every(t=>findPromptReceipt(row.workspace_network??t.network??[],row.workspaceId,t)))
    missing.push('不同轮次复用了同一操作回执 operationId');
  const reported=turns.some(t=>t.submitted_at || t.sessionId);
  const checks=[];
  const observations=[];
  let engineGrade;
  let assetChecks;
  const inputFingerprints=()=>assetChecks??=checkInputFingerprints(job);
  // A late recovery header may disqualify an apparently completed DOM turn.
  const complete=turns.length>0 && turns.length===job.prompts.length && turns.every(t=>t.status==='completed') &&
    !submissions.some(s=>s.delivery==='not-dispatched' || (s.recovery==='reattached' && s.delivery!=='reattached'));
  const manualReview=!complete || row.status!=='completed' ? [] :
    job.case_id==='OPS-C03'
      ? [{label:'复盘结论与原始事实、未决事项逐项对应',status:'pending',artifact:'处置复盘.md'}]
      : job.case_id==='OPS-C20'
        ? [{label:'Word 实际渲染页数为 2',status:'pending',artifact:'final.docx'}]
        : [];
  if(complete) {
    const sessionIds=turns.map(t=>t.sessionId), userIds=turns.map(t=>t.messageID);
    checks.push(check('已完成预期轮次并可关联同一会话',sessionIds.every(Boolean) && userIds.every(Boolean) ?
      new Set(sessionIds).size===1 && new Set(userIds).size===turns.length : null));
    checks.push(...await inputFingerprints());
    const turn=turns.at(-1);
    if (['SES-01','SES-02'].includes(job.case_id)) {
      for (const key of ['text','visible_text']) checks.push(check('最终回复 '+key+' 精确匹配',turn[key]!=null ? turn[key].trim()===job.expected.oracle.answer : null));
    } else if (['FIL-01','FIL-02','FIL-03'].includes(job.case_id)) checks.push(...simpleAttachmentChecks(job,row,turn));
    else if(job.case_id==='FIL-21') checks.push(...checkFiles(job,row,turn));
    else if(job.case_id==='INT-02'||job.case_id==='INT-03') checks.push(...checkApproval(job,row,turn,observations));
    else if(job.case_id==='INT-04') checks.push(...checkSwitch(row,turn));
    else if(['OPS-C09','OPS-C03','OPS-C20'].includes(job.case_id)) {
      try {checks.push(...await checkOps(job,turns));} catch(e){checks.push(check('完整产物检查',null,e.message));}
    } else if(job.workbuddy_fixture){
      const observation=await observeWorkBuddyOutput(job,row);
      if (observation) observations.push(observation);
      const result=row.workbuddy_grade;
      const outcome=result?.status==='passed'?true:result?.status==='failed'?false:null;
      checks.push(check('WorkBuddy 官方评分',outcome,result?.reason ?? (result?undefined:'等待官方适配器对桌面工作区评分')));
    } else if(job.generic_driver){
      checks.push(...await checkGenericCase(job,row,turns,manualReview));
      if(['ART-01','INT-06'].includes(job.case_id)){
        manualReview.push({label:'核对交付列表与实际预览，文件内容校验不覆盖界面展示',status:'pending'});
      }
    } else checks.push(check('专项验收',null,job.blockedReason));
  } else {
    checks.push(check('完成本题前置条件和全部轮次',null,row.reason ?? job.blockedReason ?? '缺少预期终态'));
    if (['OPS-C09','OPS-C03'].includes(job.case_id) && job.prompts.length===1 && turns.length===1) {
      engineGrade=await checkOpsEngineTerminal(job,row,turns[0],{rescanHistoricalOutputs});
    }
  }
  if (sessions.has(job.case_id) || singleAttachments.has(job.case_id) || job.case_id==='FIL-21') {
    engineGrade=await checkConversationEngine(job,row,turns,inputFingerprints);
  }
  for (const issue of row.verification_issues ?? []) {
    checks.push(check(issue.label,null,issue.error?.message));
    missing.push(issue.label);
  }
  if (!complete || row.status!=='completed') missing.push('本题完成终态');
  const business=checks.some(c=>c.status==='failed')?'failed':
    row.status==='completed' && checks.length && checks.every(c=>c.status==='passed')?'passed':'unverified';
  return {business,evidence:!reported?'missing':missing.length?'partial':'complete',checks,
    submissions,evidenceChecks:[check(submissionReceiptLabel,receipts?true:null)],missing,...engineGrade,
    ...(observations.length ? {observations} : {}),
    ...(manualReview.length ? {manualReview} : {})};
}
