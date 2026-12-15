import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
  return {
    case_id: job.case_id,
    run_id: job.run_id,
    workspaceId: 'ws-1',
    status: 'completed',
    workspace_network: [{
      method: 'POST',
      url: 'http://127.0.0.1:8787/workspace/ws-1/mobilecoder/session/ses-1/prompt_async',
      status: 204,
      operationId: 'op-1',
      requestBody: { messageID: 'msg-u1' },
    }],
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
    }],
  };
}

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
    await writeFile(path.join(tmp, 'workspace/output/risk.xlsx'), 'stub-xlsx', 'utf8');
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
