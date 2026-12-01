import path from 'node:path';
import { atomicWrite, cleanText, saveJson } from './storage.mjs';

const labels = {
  planned: '已列入计划', queued: '等待执行', running: '执行中', completed: '执行结束', blocked: '受阻',
  failed: '失败', timeout: '超时', cancelled: '中断', passed: '通过', unverified: '待核验',
  complete: '齐全', partial: '部分', missing: '缺失', ready: '已连接', checking: '检查中'
};

function cell(value) { return String(value ?? '—').replace(/[|\n\r]/g, ' ').slice(0,500); }
export function present(row) {
  const turns = row.turns || [];
  const tools = turns.reduce((sum, t) => sum + (t.tools?.length || 0), 0);
  return {
    case_id: row.case_id, run_id: row.run_id, status: row.status, business: row.grading?.business ?? 'unverified',
    evidence: row.grading?.evidence ?? 'missing', turns: turns.length, tools,
    elapsedMs: row.started_at && row.ended_at ? row.ended_at - row.started_at : null,
    reason: row.error?.message ?? row.blockedReason ?? row.reason ?? null,
    result: 'cases/' + row.case_id + '/result.json'
  };
}

export async function writeReport(dir, state, rows) {
  const cases = rows.map(present);
  const result = {...state, cases, counts: {
    total: cases.length, completed: cases.filter(c => c.status === 'completed').length,
    passed: cases.filter(c => c.status === 'completed' && c.business === 'passed').length,
    evidenceComplete: cases.filter(c => c.status === 'completed' && c.evidence === 'complete').length
  }};
  await saveJson(path.join(dir, 'run.json'), result);
  const lines = ['# Dev 客户端自动化测试', '', '执行编号 ' + state.runId,
    '', '模式 ' + state.mode + '，当前状态 ' + (labels[state.status] ?? state.status)];
  if (state.error) lines.push('', '运行诊断：' + cleanText(state.error.message));
  if (state.captureError) lines.push('', '采集诊断：' + cleanText(state.captureError.message));
  if (state.capture) {
    const stats=state.capture;
    const events=Object.values(stats.events ?? {}).reduce((a,b)=>a+b,0);
    lines.push('', '已记录 '+events+' 条采集事件，检测到 '+stats.observedErrors+' 次错误。见 [采集统计](capture-stats.json)。');
    if(events) lines.push('', '按 caseId、sessionId 或 requestId 查阅 [事件时间线](events.ndjson)。');
    if(stats.events?.backend) lines.push('', '本题关联的 [后台记录](backend.ndjson)。');
  }
  lines.push('', '共 ' + cases.length + ' 条用例，执行结束 ' + result.counts.completed +
    ' 条，业务通过 ' + result.counts.passed + ' 条，证据齐全 ' + result.counts.evidenceComplete + ' 条。',
    '', '| 用例 | 执行 | 业务 | 证据 | 轮数 | 工具调用 | 耗时 ms | 原因 |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | --- |');
  for (const c of cases) {
    const trace=state.capture?.traceIndexes?.includes(c.case_id) ? ' · [标识](cases/'+c.case_id+'/trace-index.json)' : '';
    lines.push('| [' + c.case_id + '](' + c.result + ')'+trace+' | ' + [labels[c.status] ?? c.status,labels[c.business] ?? c.business,
      labels[c.evidence] ?? c.evidence,c.turns,c.tools,c.elapsedMs,c.reason ? cleanText(c.reason) : ''].map(cell).join(' | ') + ' |');
  }
  lines.push('', '逐题 result.json 包含输入提示、轮次、模型与工具、断言及缺失证据。run.json 汇总本轮状态。', '');
  await atomicWrite(path.join(dir, '报告.md'), lines.join('\n'));
}
