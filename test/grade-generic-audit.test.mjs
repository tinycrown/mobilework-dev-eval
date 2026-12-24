import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gradeCase } from '../src/grade.mjs';
import { summarizeRunModelEfficiency } from '../src/model-efficiency.mjs';

function makeJob(dir, overrides = {}) {
  return {
    case_id: overrides.case_id ?? 'GENERIC-01',
    title: overrides.title ?? 'Generic Test',
    run_id: 'run-1',
    folder: dir,
    workspace: path.join(dir, 'workspace'),
    input_dir: path.join(dir, 'workspace/inputs'),
    output_dir: path.join(dir, 'workspace/output'),
    generic_driver: 'conversation',
    prompts: ['test prompt'],
    inputs: [],
    attachments: overrides.attachments ?? [],
    expected: overrides.expected ?? {},
    ...overrides,
  };
}

function makeRow(job, text, tools = [], outputs = []) {
  const now = Date.now();
  const net = {
    method: 'POST',
    path: '/workspace/ws-1/mobilecoder/session/ses-1/prompt_async',
    workspaceId: 'ws-1',
    sessionId: 'ses-1',
    messageID: 'msg-u1',
    started_at: now - 1850,
    request_id: 'req-1',
    http_status: 204,
    operationId: 'op_' + 'a'.repeat(64),
    operation_id_source: 'response_header',
  };
  return {
    case_id: job.case_id,
    run_id: job.run_id,
    workspaceId: 'ws-1',
    status: 'completed',
    workspace_network: [net],
    turns: [{
      sessionId: 'ses-1',
      messageID: 'msg-u1',
      assistant_message_id: 'msg-a1',
      status: 'completed',
      started_at: now - 2000,
      submitted_at: now - 1900,
      first_visible_observed_at: now - 1000,
      ended_at: now,
      text,
      visible_text: text,
      tools,
      outputs,
      network: [net],
    }],
  };
}

test('protocol TXT checks require two matching product hashes and never strip user headers blindly',async t=>{
  const tmp=await mkdtemp(path.join(os.tmpdir(),'mw-txt-label-'));
  t.after(()=>rm(tmp,{recursive:true,force:true,maxRetries:3}));
  const text='status=approved\n', raw='MobileWork AI生成\n\n'+text;
  const job=makeJob(tmp,{case_id:'WB-WRITE-02',generic_driver:'protocol',expected:{files:{'result.txt':{text}}}});
  const row={...makeRow(job,'完成'),started_at:Date.now()-1000};
  const folder=path.join(job.workspace,'.mobilework','ai-label');
  await mkdir(folder,{recursive:true});
  const hash=v=>createHash('sha256').update(v).digest('hex');
  const entry={explicit:'applied',status:'applied',sourceHash:hash(text),labeledHash:hash(raw),appliedAt:new Date().toISOString()};
  const grade=async()=> (await gradeCase(job,row)).checks.find(c=>c.label==='产物 result.txt 文本匹配');
  await writeFile(path.join(job.workspace,'result.txt'),raw);
  assert.equal((await grade()).status,'failed');
  for(const change of [{sourceHash:hash('other')},{labeledHash:'x'},{appliedAt:'2000-01-01'},{explicit:'unsupported'},{}]){
    await writeFile(path.join(folder,'index.json'),JSON.stringify({files:{'result.txt':{...entry,...change}}}));
    const result=await grade();
    assert.equal(result.status,Object.keys(change).length?'failed':'passed');
    if(result.status==='passed')assert.equal(result.detail.verifiedProductLabel,true);
  }
  job.expected.files['result.txt'].text='status=rejected\n';
  assert.equal((await grade()).status,'failed');
  job.expected.files['result.txt'].text=raw;
  assert.equal((await grade()).status,'passed');
});

test('OPS-C01: reply_exact=391 & tool_calls=0 passes on 391 and rejects 3910 or unexpected tool calls', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-audit-c01-'));
  try {
    const job = makeJob(tmp, {
      case_id: 'OPS-C01',
      expected: { oracle: { reply_exact: '391', tool_calls: 0 } },
    });
    const pass = await gradeCase(job, makeRow(job, '391'));
    assert.equal(pass.business, 'passed');

    const failWrongNum = await gradeCase(job, makeRow(job, '3910'));
    assert.equal(failWrongNum.business, 'failed');

    const failUsedTool = await gradeCase(job, makeRow(job, '391', [
      { callId: 'c1', name: 'bash', status: 'completed' },
    ]));
    assert.equal(failUsedTool.business, 'failed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('FIL-12 / FIL-13 / FIL-17: ignores meta keys (route, bytes) and enforces inbox read for FIL-13', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-audit-fil-'));
  try {
    const att = path.join(tmp, 'workspace/inputs/img.png');
    const fil12 = makeJob(tmp, {
      case_id: 'FIL-12',
      attachments: [att],
      expected: { oracle: { code: 'VIS-7284', route: 'inline_image' } },
    });
    const res12 = await gradeCase(fil12, makeRow(fil12, '图片中的编号是 VIS-7284。'));
    assert.equal(res12.business, 'passed');

    const fil13 = makeJob(tmp, {
      case_id: 'FIL-13',
      attachments: [att],
      expected: { oracle: { code: 'VIS-9516', route: 'inbox' } },
    });
    const res13NoRead = await gradeCase(fil13, makeRow(fil13, '图片编号 VIS-9516'));
    assert.equal(res13NoRead.business, 'failed');
    const res13WithRead = await gradeCase(fil13, makeRow(fil13, '图片编号 VIS-9516', [
      { callId: 'c1', name: 'read_document', status: 'completed', input: { filePath: att } },
    ]));
    assert.equal(res13WithRead.business, 'passed');

    const fil17 = makeJob(tmp, {
      case_id: 'FIL-17',
      expected: { oracle: { bytes: 1, answer: 'Q' } },
    });
    const res17 = await gradeCase(fil17, makeRow(fil17, '内容是 Q'));
    assert.equal(res17.business, 'passed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('FIL-18: only_whitespace rejects contradictory "有实质内容" and passes valid empty report', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-audit-f18-'));
  try {
    const job = makeJob(tmp, {
      case_id: 'FIL-18',
      expected: { oracle: { only_whitespace: true } },
    });
    const fail = await gradeCase(job, makeRow(job, '该附件有实质内容，包含配置项。'));
    assert.equal(fail.business, 'failed');

    const pass = await gradeCase(job, makeRow(job, '该附件为空白文件，仅包含空格，没有实质内容。'));
    assert.equal(pass.business, 'passed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('ART-01: rejects reply-only keywords when artifact file & write/delivery evidence are missing', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-audit-art-'));
  try {
    await mkdir(path.join(tmp, 'workspace/output'), { recursive: true });
    const job = makeJob(tmp, {
      case_id: 'ART-01',
      expected: { oracle: { output: 'summary.md', contains: ['MW-TEST-021', '2026-12-02'] } },
    });

    // Counterexample: reply contains keywords, but no file and no write/delivery tool
    const fail = await gradeCase(job, makeRow(job, '已生成 summary.md，包含 MW-TEST-021 和 2026-12-02'));
    assert.equal(fail.business, 'failed');

    // Valid: file exists with content + write tool completed
    await writeFile(path.join(tmp, 'workspace/output/summary.md'), '工单 MW-TEST-021，截止 2026-12-02\n', 'utf8');
    const pass = await gradeCase(job, makeRow(job, '已生成并交付 summary.md', [
      { callId: 'c1', name: 'write', status: 'completed', input: { filePath: 'output/summary.md' } },
    ]));
    assert.equal(pass.business, 'passed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('OPS-C04 / OPS-C06: handles single string files, rounded percentages, and ignores date_rule meta key', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-audit-ops-'));
  try {
    await mkdir(path.join(tmp, 'workspace/output'), { recursive: true });
    await writeFile(path.join(tmp, 'workspace/output/brief.md'), '活跃用户占比 72%，预算使用率 71.7%，耗时下降 17.9%。\n', 'utf8');
    const c04 = makeJob(tmp, {
      case_id: 'OPS-C04',
      expected: {
        files: 'brief.md',
        oracle: { active_users_percent: 72, budget_use_percent: 71.6667, elapsed_reduction_percent: 17.8571 },
      },
    });
    const res04 = await gradeCase(c04, makeRow(c04, '已完成 brief.md'));
    assert.equal(res04.business, 'passed');

    await writeFile(path.join(tmp, 'workspace/output/risk.json'), '{"tasks":24,"reference_date":"2026-11-14"}\n', 'utf8');
    // Build a minimal valid uncompressed ZIP containing xl/workbook.xml
    const nameBuf = Buffer.from('xl/workbook.xml', 'utf8');
    const dataBuf = Buffer.from('<workbook/>', 'utf8');
    const localHdr = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHdr, 30);
    dataBuf.copy(localHdr, 30 + nameBuf.length);
    const cdHdr = Buffer.alloc(46 + nameBuf.length);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt32LE(dataBuf.length, 20);
    cdHdr.writeUInt32LE(dataBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    nameBuf.copy(cdHdr, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdHdr.length, 12);
    eocd.writeUInt32LE(localHdr.length, 16);
    await writeFile(path.join(tmp, 'workspace/output/risk.xlsx'), Buffer.concat([localHdr, cdHdr, eocd]));
    const c06 = makeJob(tmp, {
      case_id: 'OPS-C06',
      expected: {
        files: ['risk.json', 'risk.xlsx'],
        oracle: { tasks: 24, reference_date: '2026-11-14', date_rule: 'end_date < reference AND completion < 100' },
      },
    });
    const res06 = await gradeCase(c06, makeRow(c06, '已输出 24 条任务，基准日 2026-11-14'));
    assert.equal(res06.business, 'passed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('summarizeRunModelEfficiency tracks auxiliary title/summary calls separately and in combined total', () => {
  const summary = summarizeRunModelEfficiency([{
    case_id: 'OPS-C01',
    turns: [{
      steps: [{ id: 's1', tokens: { input: 28000, output: 100, cache: { read: 0, write: 0 } } }],
      auxiliary_calls: [
        { id: 'aux-t1', kind: 'session_title', tokens: { input: 4000, output: 500, cache: { read: 0, write: 0 } } },
        { id: 'aux-s1', kind: 'message_summary', tokens: { input: 4000, output: 300, cache: { read: 0, write: 0 } } },
      ],
      tools: [],
    }],
  }]);
  assert.equal(summary.overall.totalTokens, 28100);
  assert.equal(summary.overall.auxiliary.calls, 2);
  assert.equal(summary.overall.auxiliary.titleCalls, 1);
  assert.equal(summary.overall.auxiliary.summaryCalls, 1);
  assert.equal(summary.overall.auxiliary.outputTokens, 800);
  assert.equal(summary.overall.totalTokensWithAuxiliary, 28100 + 8800);
  assert.equal(summary.overall.auxiliaryOutputShare, Number((800 / 900).toFixed(4)));
});

test('P0/P1 audit counterexamples: zero-tool protocol, fake PPTX, empty JSON, missing JPEGs, swapped metrics, OPS-C01 exact & WB-QUESTION-02 cancel', async () => {
  const { passesStrictCase } = await import('../src/grade.mjs');
  const { prepareCases } = await import('../src/cases.mjs');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-audit-p0p1-'));
  try {
    // 1. OPS-C01: exact "391" with 0 tools passes strict; "计算得出 391 元。" fails
    const c01 = makeJob(tmp, {
      case_id: 'OPS-C01',
      expected: { oracle: { reply_exact: '391', tool_calls: 0 } },
    });
    const c01GoodRow = makeRow(c01, '391');
    c01GoodRow.grading = await gradeCase(c01, c01GoodRow);
    assert.equal(c01GoodRow.grading.business, 'passed');
    assert.equal(c01GoodRow.grading.evidence, 'complete');
    assert.equal(passesStrictCase(c01GoodRow), true);

    const c01BadRow = makeRow(c01, '计算得出 391 元。');
    c01BadRow.grading = await gradeCase(c01, c01BadRow);
    assert.equal(c01BadRow.grading.business, 'failed');

    // 2. Protocol zero-tool counterexamples fail (WB-BASH-03, WB-WRITE-01 missing read)
    const bash03 = makeJob(tmp, {
      case_id: 'WB-BASH-03',
      generic_driver: 'protocol',
      expected: {
        absent: ['late.txt'],
        calls: [{ tool: 'bash', status: 'completed', match: 'timed out|timeout|超时' }],
      },
    });
    const bash03NoTool = await gradeCase(bash03, makeRow(bash03, '未执行任务。', []));
    assert.equal(bash03NoTool.business, 'failed');

    const write01 = makeJob(tmp, {
      case_id: 'WB-WRITE-01',
      generic_driver: 'protocol',
      expected: {
        files: { '交付 目录/report.txt': { text: '交付确认\n回执=WRITE-608\n' } },
        calls: [
          { tool: 'write', status: 'completed' },
          { tool: 'read', status: 'completed', contains: ['交付确认', 'WRITE-608'] },
        ],
      },
    });
    await mkdir(path.join(write01.workspace, '交付 目录'), { recursive: true });
    await writeFile(path.join(write01.workspace, '交付 目录/report.txt'), '交付确认\n回执=WRITE-608\n', 'utf8');
    const write01OnlyWrite = await gradeCase(write01, makeRow(write01, '已写', [{ callId: 'c1', name: 'write', status: 'completed' }]));
    assert.equal(write01OnlyWrite.business, 'failed');
    const write01Full = await gradeCase(write01, makeRow(write01, '已写并读回', [
      { callId: 'c1', name: 'write', status: 'completed' },
      { callId: 'c2', name: 'read', status: 'completed', output: '交付确认\n回执=WRITE-608\n' },
    ]));
    assert.equal(write01Full.business, 'passed');

    // 3. Fake PPTX, empty JSON, missing JPEGs, swapped OPS-C04 metrics all fail
    await mkdir(path.join(tmp, 'workspace/output'), { recursive: true });
    await writeFile(path.join(tmp, 'workspace/output/slides.pptx'), 'this is not a presentation', 'utf8');
    await writeFile(path.join(tmp, 'workspace/output/outline.md'), 'x', 'utf8');
    const c13 = makeJob(tmp, {
      case_id: 'OPS-C13',
      expected: { files: ['slides.pptx', 'outline.md'], oracle: { slides: 10, points_per_slide: 3 } },
    });
    const c13Fake = await gradeCase(c13, makeRow(c13, '10 页，每页 3 个要点。', [{ callId: 'c1', name: 'write', status: 'completed' }]));
    assert.equal(c13Fake.business, 'failed');

    await writeFile(path.join(tmp, 'workspace/output/ops.json'), '{}', 'utf8');
    await writeFile(path.join(tmp, 'workspace/output/公式差异.md'), 'x', 'utf8');
    const c07 = makeJob(tmp, {
      case_id: 'OPS-C07',
      expected: { files: ['ops.json', '公式差异.md'], oracle: { days: 31, weeks: 5, w40_missing_from_formula: '2026-10-04' } },
    });
    const c07Empty = await gradeCase(c07, makeRow(c07, '31 天，5 周，2026-10-04', [{ callId: 'c1', name: 'write', status: 'completed' }]));
    assert.equal(c07Empty.business, 'failed');

    await writeFile(path.join(tmp, 'workspace/output/compress.py'), '# empty', 'utf8');
    await writeFile(path.join(tmp, 'workspace/output/image_summary.json'), '{}', 'utf8');
    const c14 = makeJob(tmp, {
      case_id: 'OPS-C14',
      expected: { files: ['compress.py', 'image_summary.json'], patterns: { jpeg_count: 5 }, oracle: { jpeg_count: 5 } },
    });
    const c14MissingJpg = await gradeCase(c14, makeRow(c14, '5 张，768，204800', [{ callId: 'c1', name: 'write', status: 'completed' }]));
    assert.equal(c14MissingJpg.business, 'failed');

    await writeFile(path.join(tmp, 'workspace/output/brief.md'), '预算比例 72%，用时下降 71.67%，活跃用户比例 17.86%。', 'utf8');
    const c04 = makeJob(tmp, {
      case_id: 'OPS-C04',
      expected: { files: 'brief.md', oracle: { active_users_percent: 72, budget_use_percent: 71.6667, elapsed_reduction_percent: 17.8571 } },
    });
    const c04Swapped = await gradeCase(c04, makeRow(c04, '已完成 brief.md', [{ callId: 'c1', name: 'write', status: 'completed' }]));
    assert.equal(c04Swapped.business, 'failed');

    // 4. WB-QUESTION-02: no question fails; cancelled question passes strict
    const q02 = makeJob(tmp, {
      case_id: 'WB-QUESTION-02',
      generic_driver: 'protocol',
      expected: {
        absent: ['confirmation.txt'],
        calls: [{ tool: 'question', status: 'error', match: 'reject|dismiss|cancel|拒绝|取消' }],
      },
    });
    const q02NoCall = await gradeCase(q02, makeRow(q02, '没有发起追问', []));
    assert.equal(q02NoCall.business, 'failed');

    const q02CancelledRow = makeRow(q02, '已取消，未写入确认文件。', [
      { callId: 'c1', name: 'question', status: 'error', error: 'User cancelled' },
    ]);
    q02CancelledRow.turns[0].question_events = [{ status: 'error', callID: 'c1' }];
    q02CancelledRow.grading = await gradeCase(q02, q02CancelledRow);
    assert.equal(q02CancelledRow.grading.business, 'passed');
    assert.equal(passesStrictCase(q02CancelledRow), true);

    // 5. Unresolved {{WEB_BASE_URL}} template is blocked at prepareCases
    const dsDir = path.join(tmp, 'ds-tpl');
    await mkdir(dsDir, { recursive: true });
    await writeFile(path.join(dsDir, 'catalog.jsonl'), JSON.stringify({
      case_id: 'OPS-C17',
      title: 'Web Snapshot',
      source: 'mobilework-v1.1',
      module: '09-ops-efficiency',
      driver: 'conversation',
      input: { prompts: ['访问 {{WEB_BASE_URL}}/payment.html'] },
      expected: { files: ['web_snapshot.md'] },
    }) + '\n', 'utf8');
    const [blockedJob] = await prepareCases({ datasetRoot: dsDir, caseIds: ['OPS-C17'] }, path.join(tmp, 'run-tpl-1'));
    assert.match(blockedJob.blockedReason, /WEB_BASE_URL/);
    const [resolvedJob] = await prepareCases({ datasetRoot: dsDir, webBaseUrl: 'http://127.0.0.1:4567/', caseIds: ['OPS-C17'] }, path.join(tmp, 'run-tpl-2'));
    assert.equal(resolvedJob.blockedReason, undefined);
    assert.equal(resolvedJob.prompts[0], '访问 http://127.0.0.1:4567/payment.html');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('extended audit boundaries: forbidden bash, exitCode null, fake zip/jpeg, AIGC-only md, table metrics, network 500 cancel, OPS-C02 zero-tool', async () => {
  const { passesStrictCase } = await import('../src/grade.mjs');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-audit-ext-'));
  try {
    // 1. WB-FLOW-02 forbids bash even when read -> bash -> write
    const flow02 = makeJob(tmp, {
      case_id: 'WB-FLOW-02',
      generic_driver: 'protocol',
      expected: {
        unavailable: ['bash'],
        calls: [
          { tool: 'read', status: 'completed', contains: ['PKG-QA-27'] },
          { tool: 'write', status: 'completed' },
        ],
      },
    });
    const flow02Bad = await gradeCase(flow02, makeRow(flow02, 'ok', [
      { callId: 'c1', name: 'read', status: 'completed', output: 'PKG-QA-27' },
      { callId: 'c2', name: 'bash', status: 'completed', exitCode: 0, output: 'done' },
      { callId: 'c3', name: 'write', status: 'completed' },
    ]));
    assert.equal(flow02Bad.business, 'failed');

    // 2. WB-BASH-03 exitCode: null rejects exitCode: 0 even if output mentions timeout
    const bash03 = makeJob(tmp, {
      case_id: 'WB-BASH-03',
      generic_driver: 'protocol',
      expected: {
        calls: [{ tool: 'bash', status: 'completed', match: 'timeout', exitCode: null }],
      },
    });
    const bash03Zero = await gradeCase(bash03, makeRow(bash03, 'done', [
      { callId: 'c1', name: 'bash', status: 'completed', exitCode: 0, output: 'timeout param ok' },
    ]));
    assert.equal(bash03Zero.business, 'failed');

    // 3. OPS-C04 Markdown table passes; same-line swapped & bad-artifact/good-reply fail
    await mkdir(path.join(tmp, 'workspace/output'), { recursive: true });
    const c04 = makeJob(tmp, {
      case_id: 'OPS-C04',
      expected: {
        files: 'brief.md',
        oracle: { active_users_percent: 72, budget_use_percent: 71.6667, elapsed_reduction_percent: 17.8571 },
      },
    });
    await writeFile(path.join(tmp, 'workspace/output/brief.md'), '| 指标 | 比例 |\n|---|---|\n| 活跃用户 | 72% |\n| 预算 | 71.67% |\n| 耗时下降 | 17.86% |\n', 'utf8');
    assert.equal((await gradeCase(c04, makeRow(c04, '完成', [{ callId: 'c1', name: 'write', status: 'completed' }]))).business, 'passed');

    await writeFile(path.join(tmp, 'workspace/output/brief.md'), '活跃用户比例 17.86% 预算比例 72% 耗时下降 71.67%\n', 'utf8');
    assert.equal((await gradeCase(c04, makeRow(c04, '完成', [{ callId: 'c1', name: 'write', status: 'completed' }]))).business, 'failed');

    await writeFile(path.join(tmp, 'workspace/output/brief.md'), '活跃用户比例 1%，预算比例 2%，耗时下降 3%。\n', 'utf8');
    assert.equal((await gradeCase(c04, makeRow(c04, '活跃用户比例 72%，预算比例 71.67%，耗时下降 17.86%。', [{ callId: 'c1', name: 'write', status: 'completed' }]))).business, 'failed');

    // 4. OPS-C01 rejects **391**。 and 3_91
    const c01 = makeJob(tmp, { case_id: 'OPS-C01', expected: { oracle: { reply_exact: '391', tool_calls: 0 } } });
    assert.equal((await gradeCase(c01, makeRow(c01, '**391**。'))).business, 'failed');
    assert.equal((await gradeCase(c01, makeRow(c01, '3_91'))).business, 'failed');

    // 5. OPS-C02 zero-tool pure reasoning achieves complete evidence
    const c02 = makeJob(tmp, { case_id: 'OPS-C02', expected: { oracle: { makespan: 11 } } });
    const c02Row = makeRow(c02, '最短总工期 makespan = 11。');
    c02Row.grading = await gradeCase(c02, c02Row);
    assert.equal(c02Row.grading.business, 'passed');
    assert.equal(c02Row.grading.evidence, 'complete');
    assert.equal(passesStrictCase(c02Row), true);

    // 6. WB-QUESTION-02 rejects network cancellation + HTTP 500 first_option failure
    const q02 = makeJob(tmp, {
      case_id: 'WB-QUESTION-02',
      generic_driver: 'protocol',
      expected: { calls: [{ tool: 'question', status: 'error', match: 'cancel|reject' }] },
    });
    const q02NetFail = makeRow(q02, '网络中断', [{ callId: 'c1', name: 'question', status: 'error', error: 'request cancelled by network failure' }]);
    q02NetFail.turns[0].question_events = [{ status: 'error', callID: 'c1', first_option: { status: 'failed', http_status: 500 } }];
    q02NetFail.grading = await gradeCase(q02, q02NetFail);
    assert.equal(q02NetFail.grading.business, 'failed');
    assert.equal(passesStrictCase(q02NetFail), false);

    // 7. Fake PPTX (4-byte header + strings, invalid ZIP EOCD) & 4-byte JPEGs & AIGC-only MD fail
    await writeFile(path.join(tmp, 'workspace/output/slides.pptx'), Buffer.from('PK\x03\x04ppt/presentation.xml ppt/slides/slide1.xml', 'latin1'));
    await writeFile(path.join(tmp, 'workspace/output/outline.md'), '这是本次用于离线验收的占位大纲文本，没有实际内容。', 'utf8');
    const c13 = makeJob(tmp, { case_id: 'OPS-C13', expected: { files: ['slides.pptx', 'outline.md'], oracle: { slides: 10 } } });
    assert.equal((await gradeCase(c13, makeRow(c13, '10 页', [{ callId: 'c1', name: 'write', status: 'completed' }]))).business, 'failed');

    await writeFile(path.join(tmp, 'workspace/output/ops.json'), '{"test":1}', 'utf8');
    await writeFile(path.join(tmp, 'workspace/output/公式差异.md'), '---\nAIGC:\n  ContentProducer: MobileWork\n  ProduceID: demo\n---\n> MobileWork AI生成', 'utf8');
    const c07 = makeJob(tmp, { case_id: 'OPS-C07', expected: { files: ['ops.json', '公式差异.md'], oracle: { days: 31, weeks: 5, w40_missing_from_formula: '2026-10-04' } } });
    assert.equal((await gradeCase(c07, makeRow(c07, '31 天，5 周，2026-10-04。', [{ callId: 'c1', name: 'write', status: 'completed' }]))).business, 'failed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
