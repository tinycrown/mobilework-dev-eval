import path from 'node:path';
import {readFile,stat} from 'node:fs/promises';
import {analyzeNetworkTimeline} from './network-analysis.mjs';
import {saveJson} from './storage.mjs';

// Bulk analysis is post-run and optional. Do not turn a full disk or a large
// trace into a failed campaign. The raw timeline stays available for offline use.
async function records(file,limit,live=false){
  const info=await stat(file);
  if(!info.isFile()||info.size>limit)throw new Error('size-limit');
  const body=await readFile(file,'utf8');
  const source=live?body.slice(0,body.lastIndexOf('\n')+1):body;
  return source.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
}
export async function networkReport(dir,stats,{serverLog,limit=48*1024*1024,onRecords}={}){
  if(!stats || (!stats.requests&&!stats.writeErrors&&!stats.observerErrors))return null;
  try{
    const events=await records(path.join(dir,'network-timeline.ndjson'),limit);
    let serverEvents,serverLogUnavailable=false;
    if(serverLog)try{serverEvents=await records(serverLog,limit,true);}catch{serverLogUnavailable=true;}
    onRecords?.(events,serverEvents);
    const a=analyzeNetworkTimeline(events,{serverEvents});
    const incomplete=!!(stats.dropped||stats.evicted||stats.writeErrors||stats.observerErrors||
       a.overall.requests!==stats.requests||events.at(-1)?.kind!=='end'||serverLogUnavailable);
    const meta={status:incomplete?'partial':'complete',serverLogUnavailable,
      source:'network-timeline.ndjson',file:'network-analysis.json'};
    await saveJson(path.join(dir,meta.file),{...a,...meta});
    const groups=['summaryGet','summaryOptions','workspaceList','permissions'];
    return {...meta,requests:a.overall.requests,options:a.options.requests,
      messageConflicts:a.messageConflicts,conflictSamples:a.conflictSamples,
      timings:Object.fromEntries(groups.map(k=>[k,{requests:a[k].requests,responses:a[k].responses,
        canceled:a[k].canceled,sendSamples:a[k].toSendMs.count,sendP95:a[k].toSendMs.p95,
        waitSamples:a[k].waitHeadersMs.count,waitP95:a[k].waitHeadersMs.p95,
        serverP95:a.server?.[k]?.durationMs?.p95??null}])),
      approvals:a.approvals.map(p=>({permissionId:p.permissionId,requestId:p.requestId,
        status:p.httpStatus??p.errorCode??'未知',elapsedMs:p.elapsedMs,beforePreflightMs:p.beforePreflightMs,preflightMs:p.preflightMs,
        toSendMs:p.toSendMs,waitHeadersMs:p.waitHeadersMs,serverDurationMs:p.serverDurationMs,
        serverMatch:p.serverMatch,summaryGet:p.inFlight?.summaryGet,options:p.inFlight?.options}))};
  }catch(e){return {status:e.message==='size-limit'?'deferred':'unavailable'};}
}

export function renderNetworkReport(net) {
  if(!net)return [];
  const lines=['','## 全窗口请求分段',''];
  if(!net.file)return [...lines,net.status==='deferred'?
    '时间线超过自动分析的大小上限，保留 [原始文件](network-timeline.ndjson) 供离线分析。':
    '网络时间线不可用，请查看采集统计。'];
  lines.push('[请求时序](network-timeline.ndjson) · [分段统计与审批关联](network-analysis.json)','');
  if(net.status==='partial')lines.push('采集或匹配输入不完整，以下仅统计可用记录。','');
  const ms=v=>Number.isFinite(v)?String(Number(v.toFixed(2))):'—';
  const labels={summaryGet:'交付摘要 GET',summaryOptions:'交付摘要 OPTIONS',workspaceList:'工作区列表 GET',permissions:'普通审批 POST'};
  lines.push('| 路由 | 发起 | 响应 | 取消 | 发送前 P95 ms（样本） | 等首字节 P95 ms（样本） | 服务端 P95 ms |',
    '|---|---:|---:|---:|---:|---:|---:|');
  for(const [k,v] of Object.entries(net.timings))lines.push('| '+[labels[k],v.requests,v.responses,v.canceled,
    ms(v.sendP95)+'（'+v.sendSamples+'）',ms(v.waitP95)+'（'+v.waitSamples+'）',ms(v.serverP95)].join(' | ')+' |');
  lines.push('','发送前包括可能的预检、连接和调度等待。首字节等待包括传输和服务端处理。服务端列按独立日志汇总，也包含窗口外直连调用。缺测以 — 表示，分位数不能直接相减。');
  if(net.messageConflicts){
    lines.push('', '会话消息 GET 返回 409 共 '+net.messageConflicts+' 次。已取得错误码的抽样有 '+net.conflictSamples.length+' 次。');
    for(const s of net.conflictSamples)lines.push('- '+[s.workspaceId,s.requestId,s.code,s.causeCode].filter(Boolean).join(' · '));
  }
  if(net.approvals.length){
    lines.push('','| 审批 ID | 结果 | 总耗时 ms | 预检前 ms | 预检 ms | 发送前 ms | 等首字节 ms | 服务端 ms | 同源在途摘要 GET / 全部预检 |',
      '|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for(const p of net.approvals)lines.push('| '+[p.permissionId??'—',p.status,ms(p.elapsedMs),
      ms(p.beforePreflightMs),ms(p.preflightMs),ms(p.toSendMs),ms(p.waitHeadersMs),ms(p.serverDurationMs),ms(p.summaryGet)+' / '+ms(p.options)].join(' | ')+' |');
    lines.push('','预检时间与发送前区间可能重叠。仅同一工作区、同一审批 ID 和唯一时间窗匹配时列出单笔服务端耗时。取消且无响应的请求可能缺少发送时刻。');
  }
  return lines;
}
