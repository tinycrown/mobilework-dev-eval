import {describeSubmission} from './submission-receipt.mjs';
import {modelBinding} from './desktop-controls.mjs';
import {summarizeModels} from './model-streams.mjs';

const difference=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)?Math.round(b-a):null;

export function desktopDiagnostics(rows,product,streams) {
  const turns=[];
  for(const row of rows){
    if(row.transport==='local'||row.case_id==='FLOW-SESSION-LOOPBACK')continue;
    for(const t of row.turns??[]){
      if(!t.submitted_at&&!t.submission_correlation)continue;
      if(t.submit_channel==='desktop-loopback-engine')continue;
      const receipt=row.grading?.submissions?.find(s=>s.turn===t.index)??describeSubmission(row,t);
      const step=t.steps?.at(-1);
      const stop=step?.id===t.assistant_message_id&&step?.finish==='stop'?step.time?.completed:null;
      const sample=t.transcript_timing;
      const dom=sample&&sample.assistant_id===t.assistant_message_id&&sample.user_id===t.messageID?sample:null;
      const read=t.desktop_reply_readback;
      const confirmed=read?.status==='confirmed'&&read.assistant_id===t.assistant_message_id?read.ended_at:null;
      turns.push({caseId:row.case_id,turn:t.index,model:modelBinding(t),receipt,
        readback:{engineStopAt:stop??null,domAt:dom?.dom_at??null,visibleFrameAt:dom?.visible_at??null,
          finalTextObservedAt:t.final_text_observed_at??null,confirmedAt:confirmed??null,
          stopToDomMs:difference(stop,dom?.dom_at),domToVisibleMs:difference(dom?.dom_at,dom?.visible_at),
          domToConfirmationMs:difference(dom?.dom_at,confirmed),stopToConfirmationMs:difference(stop,confirmed),
          readProbeCount:t.dom_read_probes?.length??0,
          maxEntryDelayMs:t.dom_read_probes?.length?Math.max(...t.dom_read_probes.map(p=>p.entry_delay_ms)):null,
          recovered:!!read?.late_confirmed,slowReads:t.slow_dom_reads?.length??0,hardTimeouts:t.cdp_read_timeouts??0}});
    }
  }
  const count=state=>turns.filter(t=>t.receipt.operation===state).length;
  const returned=count('valid'),absent=count('absent');
  const observed=returned&&absent?'mixed':returned?'returned':absent?'absent':'unknown';
  const version=product?.version??null;
  // No version alone proves a missing header. Require observations on this build.
  const operationHeader={version,observed,returned,absent,invalid:count('invalid'),conflicts:count('conflict'),
    incomplete:count('unobserved'),strictRequiresId:true,
    note:absent&&/^MW-V1\.3\.0$/.test(version)?'1.3.0 已观测到未返回操作 ID，需核对当前接口约定。':null};
  return {turns,operationHeader,models:summarizeModels(streams?.samples??[])};
}

export function diagnosticsMarkdown(report,cell){
  const {turns,operationHeader:h,models}=report.desktopDiagnostics;
  if(!turns.length)return [];
  const out=['','## 桌面投递、模型与读回','',
    '客户端 '+cell(h.version)+'，操作 ID 有效 '+h.returned+' 轮、明确缺失 '+h.absent+' 轮、格式异常 '+h.invalid+' 轮、冲突 '+h.conflicts+
    ' 轮、采集不全 '+h.incomplete+' 轮。'+(h.note??'')+'缺失时仍保留独立投递核验，严格验收要求有效回执。','',
    '| 用例 / 轮 | 指定模型 | 实际模型 | 模型核对 | 引擎 stop → 正文 DOM | DOM → 可见帧 | DOM → 脚本确认 | stop → 确认 | 最大进入等待 | 慢读 / 硬超时 | 迟到确认 |',
    '|---|---|---|---|---:|---:|---:|---:|---:|---|---|'];
  for(const {caseId,turn,model,readback:r} of turns){
    out.push('| '+[caseId+' / '+turn,model.selected,model.actual.join('、')||null,
      ({default:'沿用客户端',unverified:'缺证据',matched:'一致',mismatch:'不一致'})[model.status],
      r.stopToDomMs,r.domToVisibleMs,r.domToConfirmationMs,r.stopToConfirmationMs,r.maxEntryDelayMs,r.slowReads+' / '+r.hardTimeouts,
      r.recovered?'是':'否'].map(cell).join(' | ')+' |');
  }
  out.push('','单位 ms。正文首次进入 DOM 可早于引擎 stop，保留负差。可见帧按前台窗口内的布局判断。进入等待从脚本发出读请求计至页面开始执行，含 CDP 传递与排队。缺测显示 —。');
  if(report.modelStreams){
    out.push('','### 实际模型流耗时','',
      '按同会话、同用户消息、唯一引擎步骤与请求 ID 关联。采集状态 '+cell(report.modelStreams.status)+
      '。首包与首个正文或推理片段均为应用侧观测，首片段用作 TTFT 近似值。速率按有效请求的输出 token 数除以首包至流结束总秒数估算。');
    if(models.length){
      out.push('','| 模型 | 请求 | 首包 P50 / P95 | 首片段 P50 / P95 | 首推理 P50 | 首正文 P50 | 工具启动等待 P95 | 估计 token/s |',
        '|---|---:|---:|---:|---:|---:|---:|---:|');
      const pair=s=>s.n?s.p50+' / '+s.p95+' (n='+s.n+')':null;
      for(const m of models)out.push('| '+[m.model,m.requests,pair(m.firstChunkMs),pair(m.firstPartMs),m.firstReasoningMs.p50,
        m.firstTextMs.p50,m.toolWaitMs.p95,m.approxTokensPerSecond].map(cell).join(' | ')+' |');
    }
  }
  return out;
}
