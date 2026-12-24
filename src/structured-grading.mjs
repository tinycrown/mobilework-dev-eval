import path from 'node:path';
import {readFile,stat} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {sha256File} from './hash.mjs';

const check=(label,value,detail)=>({label,status:value==null?'unverified':value?'passed':'failed',detail});
async function text(file){
  if(!file || (await stat(file)).size>8*1024*1024)return '';
  return (await readFile(file,'utf8')).replace(/^\uFEFF/,'');
}
function json(raw){
  try{return JSON.parse(raw)}catch{return null}
}
const array=v=>Array.isArray(v)?v:[];
const sorted=v=>[...v].sort();
const total=v=>v.reduce((a,b)=>a+b,0);
const unfence=s=>s.trim().replace(/^~~~(?:json)?\s*([\s\S]*?)\s*~~~$/i,'$1')
  .replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i,'$1');

export function checkReplyJSON(raw,expected){
  const actual=json(raw);
  if(!expected)return [check('直接回复 JSON 的参考答案',null)];
  const strict=!!actual && typeof actual==='object' && !Array.isArray(actual);
  // Inspect the sole fenced block for diagnostics only. It cannot satisfy the wire format.
  const fenced=raw.match(/^\s*\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}/i);
  const body=strict?actual:json(fenced?.[1]);
  const matches=!!body && isDeepStrictEqual(sorted(Object.keys(body)),sorted(Object.keys(expected))) &&
    Object.entries(expected).every(([k,v])=>Array.isArray(v)?
      Array.isArray(body[k]) && new Set(body[k]).size===body[k].length && isDeepStrictEqual(sorted(v),sorted(body[k])):
      isDeepStrictEqual(v,body[k]));
  return [check('仅回复单个原始 JSON 对象',strict,{fenced:!!fenced}),check('字段类型、值与无重复集合',matches)];
}

export function checkSchedule(raw,oracle){
  const data=json(unfence(raw));
  const schedule=array(data?.schedule);
  const ids=Object.keys(oracle.duration);
  const byId=new Map(schedule.map(r=>[r?.task,r]));
  const complete=schedule.length===ids.length && ids.every(id=>byId.has(id)) &&
    schedule.every(r=>Number.isFinite(r.start)&&r.start>=0 && Number.isFinite(r.end) &&
      (typeof r.worker==='string' || Number.isInteger(r.worker)) && String(r.worker).trim());
  if(!complete)return [check('排程逐项提供唯一任务、执行者与起止时间',false)];
  const workers=new Set(schedule.map(r=>String(r.worker).trim()));
  const overlaps=schedule.some((a,i)=>schedule.slice(i+1).some(b=>String(a.worker).trim()===String(b.worker).trim() &&
    a.start<b.end && b.start<a.end));
  const duration=Object.fromEntries(schedule.map(r=>[r.task,r.end-r.start]));
  const validDeps=ids.every(id=>oracle.predecessors[id].every(prev=>byId.get(prev)?.end<=byId.get(id).start));
  const proof=typeof data.proof==='string'?data.proof.trim():'';
  return [
    check('逐任务工期等于结束时间减开始时间',isDeepStrictEqual(duration,oracle.duration),duration),
    check('所有前置任务在开工前完成',validDeps),
    check('两名执行者各自时间不重叠',workers.size===2&&!overlaps),
    check('工期、末项与最晚结束一致',data.makespan===oracle.makespan &&
      Math.max(...schedule.map(r=>r.end))===data.makespan && byId.get('F')?.end===data.makespan),
    check('提供不超过 120 字的下界说明',!!proof && [...proof].length<=120,{characters:[...proof].length})
  ];
}

function paymentChecks(data,ref){
  const rows=array(data?.payments);
  const amounts=rows.map(p=>p?.amount);
  const checks=[
    check('付款记录条数',Array.isArray(data?.payments)?rows.length===ref.payment_count:null,{actual:rows.length}),
    check('逐笔金额与含税合计',rows.length>0 && amounts.every(Number.isFinite) && total(amounts)===ref.gross_total &&
      (data?.gross_total??data?.total_amount_incl_tax)===ref.gross_total &&
      (!ref.payment_amounts || isDeepStrictEqual(amounts,ref.payment_amounts)),{amounts}),
    check('逐期列明非空触发条件',rows.length>0 && rows.every(p=>typeof p?.trigger==='string' && p.trigger.trim())?true:null)
  ];
  if(ref.dates)checks.push(check('交付、集成与终验日期',data?.key_dates?
    isDeepStrictEqual(['software_delivery','integration','final_acceptance'].map(k=>data.key_dates[k]),ref.dates):null));
  for(const [k,value] of [['delay_rate',data?.late_delivery_penalty?.daily_rate],['delay_cap',data?.late_delivery_penalty?.cap],
    ['confidentiality',data?.confidentiality_breach_ratio]]){
    if(k in ref)checks.push(check('合同费率 '+k,value==null?null:value===Number(ref[k])));
  }
  return checks;
}

// Inspect an actual successful invocation. Echoing the filename, installing a package,
// or a later validation command is not evidence that the delivered script ran.
export function scriptCalls(tools,file){
  if(!file)return [];
  return tools.filter(tool=>{
    if(!tool.callId || tool.status!=='completed'||(tool.exitCode??tool.metadata?.exitCode)!==0 ||
       !/^(?:bash|powershell|terminal|shell)$/.test(tool.name))return false;
    const input=tool.input,cmd=input?.command;
    if(typeof cmd!=='string'||/[\n;&|]/.test(cmd))return false;
    const m=cmd.match(/^\s*(?:&\s*)?(?:"(?:[^"]*[\\/])?(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?"|(?:[^\s"']*[\\/])?(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?)\s+(?:-(?:3|u|B|I)\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?=\s|;|$)/i);
    if(!m)return false;
    const name=m[1]??m[2]??m[3];
    const cwd=input.workdir??input.cwd;
    if(!path.isAbsolute(name) && !(typeof cwd==='string'&&path.isAbsolute(cwd)))return false;
    return path.relative(file,path.resolve(cwd||'.',name))==='';
  }).map(t=>t.callId);
}

async function reportChecks(artifacts,ref,tools){
  const html=(await text(artifacts.get('report.html'))).replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'');
  const images=[...html.matchAll(/<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))[^>]*>/gi)]
    .map(m=>(m[1]??m[2]??m[3]).replace(/^\.\//,''));
  const png=artifacts.get(ref.html_image_path);
  const calls=scriptCalls(tools,artifacts.get(ref.executed_script));
  const data=json(await text(artifacts.get('ops_report.json')));
  const daily=array(data?.daily);
  const dates=daily.map(d=>d?.date);
  const checks=[
    check('HTML 图片相对引用及本地 PNG',images.includes(ref.html_image_path) && !!png &&
      (await readFile(png)).subarray(0,8).toString('hex')==='89504e470d0a1a0a',{images}),
    check('HTML 未引用网络资源',!!html&&!/<(?:script|img|link|base|iframe|source)\b[^>]*?\s(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i.test(html)),
    check('运行交付脚本并成功退出',calls.length>0,{callIds:calls}),
    check('明细覆盖完整日期',daily.length?daily.length===ref.days &&
      dates.every((d,i)=>d==='2026-10-'+String(i+1).padStart(2,'0')):null)
  ];
  if(ref.paid_sum!=null){
    const readable=daily.length>0 && daily.every(d=>Number.isFinite(d?.dau)&&Number.isFinite(d?.revenue));
    const dau=daily.map(d=>d?.dau);
    const extreme=fn=>[dates[dau.indexOf(fn(...dau))],fn(...dau)];
    checks.push(check('明细重算付费总额、峰谷和日活变化',readable?
      total(daily.map(d=>d.revenue))===ref.paid_sum && isDeepStrictEqual(extreme(Math.max),ref.peak) &&
      isDeepStrictEqual(extreme(Math.min),ref.trough) && dau[19]-dau[18]===ref.dau_delta_20_vs_19:null));
    if(ref.weeks)checks.push(check('周标签范围、原公式范围与重算值',Array.isArray(data?.weekly_label_vs_formula)?
      ref.weeks.every(w=>data.weekly_label_vs_formula.some(v=>v?.week===w.week &&
      v.correct_sum===w.daily_dau_recalculated && isDeepStrictEqual([v.label_start,v.label_end],w.expected_range) &&
      isDeepStrictEqual([v.inferred_start,v.inferred_end],w.source_formula_range))):null));
  }
  return checks;
}

export async function structuredChecks(job,raw,artifacts,tools){
  const {case_id:id,expected}=job,oracle=expected.oracle;
  if(id==='OPS-C02' && oracle?.duration && oracle.predecessors)return checkSchedule(raw,oracle);
  if(expected.rule!=='strict_reply_json' && !['OPS-C05','OPS-C11'].includes(id))return null;
  let ref={};
  if(job.reference_path){
    if(job.reference_sha256 && await sha256File(job.reference_path)!==job.reference_sha256)return [check('参考答案指纹',null)];
    ref=json(await text(job.reference_path))?.expected;
    if(!ref)return [check('读取本题参考答案',null)];
  }
  if(expected.rule==='strict_reply_json')return checkReplyJSON(raw,job.reference_path?ref:null);
  if(id==='OPS-C05' && oracle?.payment_count!=null)return paymentChecks(json(await text(artifacts.get('contract.json'))),{...ref,...oracle});
  if(id==='OPS-C11' && oracle?.html_image_path && oracle.executed_script)return reportChecks(artifacts,{...ref,...oracle},tools);
  return null;
}
