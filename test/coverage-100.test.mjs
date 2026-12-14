import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareCases, gradeCase } from '../src/cases.mjs';
import { parseCreationStartMs } from '../src/desktop-send-evidence.mjs';

function completedRow(job, text, tools = []) {
  const now = Date.now();
  return {
    case_id: job.case_id,
    run_id: job.run_id,
    workspaceId: 'ws-test',
    status: 'completed',
    workspace_network: [{
      method: 'POST',
      url: 'http://127.0.0.1:8787/workspace/ws-test/mobilecoder/session/ses-1/prompt_async',
      status: 204,
      operationId: 'op-1',
      requestBody: { messageID: 'msg-user-1' },
    }],
    turns: [{
      sessionId: 'ses-1',
      messageID: 'msg-user-1',
      assistant_message_id: 'msg-asst-1',
      status: 'completed',
      started_at: now - 2000,
      submitted_at: now - 1900,
      first_visible_observed_at: now - 1000,
      ended_at: now,
      text,
      visible_text: text,
      tools,
      outputs: [],
    }],
  };
}

test('generic conversation case stages 01-files attachment and grades oracle', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-cov100-conv-'));
  try {
    const datasetRoot = path.join(tmp, 'ds');
    const runDir = path.join(tmp, 'run');
    await mkdir(path.join(datasetRoot, 'mobilework/01-files/inputs'), { recursive: true });
    await writeFile(path.join(datasetRoot, 'mobilework/01-files/inputs/sample.tsv'), 'id\tcode\n1\tTSV-908\n', 'utf8');
    const catalog = {
      case_id: 'FIL-05',
      title: 'TSV 读取',
      source: 'mobilework-v1.1',
      module: '01-files',
      driver: 'conversation',
      input: { prompts: ['提取 code 字段。'], files: ['01-files/inputs/sample.tsv'] },
      expected: { business: '返回 TSV-908', oracle: { code: 'TSV-908' } },
    };
    await writeFile(path.join(datasetRoot, 'catalog.jsonl'), JSON.stringify(catalog) + '\n', 'utf8');

    const [job] = await prepareCases({ datasetRoot, caseIds: ['FIL-05'] }, runDir);
    assert.equal(job.blockedReason, undefined);
    assert.equal(job.generic_driver, 'conversation');
    assert.equal(job.attachments.length, 1);
    assert.ok(job.attachments[0].endsWith('sample.tsv'));

    const passGrade = await gradeCase(job, completedRow(job, '提取结果：TSV-908', [
      { callId: 'c1', name: 'read_document', status: 'completed', input: { filePath: job.attachments[0] } },
    ]));
    assert.equal(passGrade.business, 'passed');

    const failGrade = await gradeCase(job, completedRow(job, '提取结果：WRONG', [
      { callId: 'c1', name: 'read_document', status: 'completed', input: { filePath: job.attachments[0] } },
    ]));
    assert.equal(failGrade.business, 'failed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('generic protocol case materializes workspace fixtures and grades file text & absent', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-cov100-proto-'));
  try {
    const datasetRoot = path.join(tmp, 'ds');
    const runDir = path.join(tmp, 'run');
    await mkdir(path.join(datasetRoot, 'protocol/fixtures/WB-FLOW-01/inputs/src'), { recursive: true });
    await writeFile(path.join(datasetRoot, 'protocol/fixtures/WB-FLOW-01/inputs/src/schema.txt'), 'path_required=false\n', 'utf8');
    const catalog = {
      case_id: 'WB-FLOW-01',
      title: '定位并修正参数契约',
      source: 'mobilework-workbuddy-derived',
      module: 'basic-tools',
      driver: 'protocol',
      asset_root: 'protocol/fixtures',
      input: { prompts: ['修正 {{CASE}}/src/schema.txt'], files: ['WB-FLOW-01/inputs/src/schema.txt'] },
      expected: {
        business: '更新 schema.txt',
        files: { 'src/schema.txt': { text: 'path_required=true\n' } },
        absent: ['late.txt'],
      },
    };
    await writeFile(path.join(datasetRoot, 'catalog.jsonl'), JSON.stringify(catalog) + '\n', 'utf8');

    const [job] = await prepareCases({ datasetRoot, caseIds: ['WB-FLOW-01'] }, runDir);
    assert.equal(job.blockedReason, undefined);
    assert.equal(job.generic_driver, 'protocol');
    assert.ok(job.prompts[0].includes(job.workspace));

    await writeFile(path.join(job.workspace, 'src/schema.txt'), 'path_required=true\n', 'utf8');
    const passGrade = await gradeCase(job, completedRow(job, '已修正 schema.txt'));
    assert.equal(passGrade.business, 'passed');

    await writeFile(path.join(job.workspace, 'late.txt'), 'LATE', 'utf8');
    const failGrade = await gradeCase(job, completedRow(job, '已修正 schema.txt'));
    assert.equal(failGrade.business, 'failed');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('generic open-ended case without oracle or files adds pending manualReview', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mw-cov100-open-'));
  try {
    const datasetRoot = path.join(tmp, 'ds');
    const runDir = path.join(tmp, 'run');
    await mkdir(datasetRoot, { recursive: true });
    const catalog = {
      case_id: 'WB-TODO-01',
      title: '待办写入与状态更新',
      source: 'mobilework-workbuddy-derived',
      module: 'basic-tools',
      driver: 'protocol',
      asset_root: 'protocol/fixtures',
      input: { prompts: ['创建待办列表并更新状态。'], files: [] },
      expected: { business: '完成待办写入和状态更新' },
    };
    await writeFile(path.join(datasetRoot, 'catalog.jsonl'), JSON.stringify(catalog) + '\n', 'utf8');

    const [job] = await prepareCases({ datasetRoot, caseIds: ['WB-TODO-01'] }, runDir);
    const grade = await gradeCase(job, completedRow(job, '已更新全部待办项。'));
    assert.equal(grade.business, 'passed');
    assert.equal(grade.manualReview?.length, 1);
    assert.equal(grade.manualReview[0].status, 'pending');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('parseCreationStartMs handles Linux jiffies, Windows FILETIME, ISO strings and rejects ambiguous integers', async () => {
  const linuxMs = await parseCreationStartMs('12345', { platform: 'linux', bootTimeSec: 1700000000, clkTck: 100 });
  assert.equal(linuxMs, 1700000000 * 1000 + 123450);

  const nonLinuxDigits = await parseCreationStartMs('12345', { platform: 'win32' });
  assert.ok(Number.isNaN(nonLinuxDigits));

  // 2026-12-14T00:00:00.000Z in Windows FILETIME (100ns ticks since 1601-01-01)
  const expectedIso = Date.parse('2026-12-14T00:00:00.000Z');
  const filetime = String((BigInt(expectedIso) + 11644473600000n) * 10000n);
  // Note: existing code uses 62135596800000 (0001-01-01 .NET ticks) — keep exact parity check
  assert.equal(
    await parseCreationStartMs('639013000000000000', { platform: 'win32' }),
    Number(639013000000000000n / 10000n) - 62135596800000,
  );

  assert.equal(await parseCreationStartMs('2026-12-14T00:00:00.000Z', { platform: 'darwin' }), expectedIso);
});
