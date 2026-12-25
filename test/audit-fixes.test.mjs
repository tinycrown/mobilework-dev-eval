import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCampaign } from './fixture-campaign.mjs';
import { createCollector } from '../src/collector.mjs';
import { observeFailedAttempt } from '../src/desktop-settlement.mjs';
import { hasActiveLaterSessionTurn, turnProgressFingerprint } from '../src/dev-observation.mjs';
import { findRetryRecoveryUser, inventory, isRetryableEngineError } from '../src/dev-turn.mjs';
import { summarizeFlowMetrics } from '../src/flow-metrics.mjs';
import { gradeCase, hasApprovalAssist, hasAutoApprovalFailure, hasQuestionAssist, hasQuestionFailure, passesStrictCase, stripProductAigcMarkdown } from '../src/grade.mjs';
import { present, writeReport } from '../src/report.mjs';
import { platformBinary, pythonCandidates, resolveBun } from '../src/runtime-tools.mjs';
import { resolveModelProxy } from '../src/special-model.mjs';
import { atomicWrite, cleanText } from '../src/storage.mjs';
import { maybeAssistStalledApproval } from '../src/unified-approval.mjs';
import { makeValidationPlan, summarizeValidation } from '../src/validation.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('resolveBun prefers bunPath, then client sidecar, then PATH fallback', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-runtime-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(resolveBun({ bunPath: '/custom/bun', clientRoot: root }), '/custom/bun');
  assert.equal(resolveBun({ clientRoot: root }), platformBinary('bun'));
  const sidecarDir = path.join(root, 'apps/desktop/resources/sidecars');
  await mkdir(sidecarDir, { recursive: true });
  const sidecar = path.join(sidecarDir, platformBinary('bun'));
  await writeFile(sidecar, 'fixture');
  assert.equal(resolveBun({ clientRoot: root }), sidecar);
  assert.deepEqual(pythonCandidates('/custom/python', root), ['/custom/python']);
  assert.ok(pythonCandidates(null, root).length >= 2);
});

test('resolveModelProxy retries inspectProduct once when binding failed transiently', async () => {
  let calls = 0;
  const controller = new AbortController();
  const cancelled = Error('stop after re-inspect');
  await assert.rejects(
    resolveModelProxy(
      { clientRoot: os.tmpdir(), cdpUrl: 'http://127.0.0.1:9241' },
      controller.signal,
      { runtimeBindingError: '读取 Windows 调试进程信息超时', runtimeBindingTransient: true },
      {
        inspect: async () => {
          calls++;
          controller.abort(cancelled);
          throw cancelled;
        },
      },
    ),
    error => error === cancelled,
  );
  assert.equal(calls, 1);

  let mismatchCalls = 0;
  await assert.rejects(
    resolveModelProxy(
      { clientRoot: os.tmpdir(), cdpUrl: 'http://127.0.0.1:9241' },
      new AbortController().signal,
      { runtimeBindingError: '配置的 Electron 用户目录与当前调试进程不一致' },
      {
        inspect: async () => {
          mismatchCalls++;
          return {};
        },
      },
    ),
    { blocked: true, code: 'MODEL_PROXY_RUNTIME_UNBOUND' },
  );
  assert.equal(mismatchCalls, 0);
});

test('summarizeValidation preserves failed status when a case crashes with unverified grading', () => {
  const modules = [{ id: 'ses', title: '会话', chains: ['send'] }];
  const chains = [{
    id: 'send', version: '1.0.0', title: '发送',
    checkpoints: [{ id: 'run', title: '执行', scope: 'desktop', caseIds: ['SES-02'] }],
  }];
  const plan = makeValidationPlan({
    modules, chains, builtinCases: [], moduleIds: ['ses'],
  });
  const outcome = summarizeValidation(plan, [{
    case_id: 'SES-02', status: 'failed', reason: '未捕获脚本异常',
    grading: { business: 'unverified', evidence: 'partial', checks: [] },
  }]);
  assert.equal(outcome.chains[0].status, 'failed');
  assert.equal(outcome.scopeStatus, 'failed');
});

test('FIL-21 desktop grading maps oracle values by filename regardless of attachment order', async () => {
  const job = {
    case_id: 'FIL-21', run_id: 'run-fil21', prompts: ['读取三个附件'], inputs: [],
    attachments: ['/tmp/delivery.docx', '/tmp/orders.csv', '/tmp/work-order.txt'],
    expected: { oracle: { order: 'MW-CUSTOM-999', total: 420, owner: '陈默' } },
  };
  const row = {
    case_id: 'FIL-21', run_id: 'run-fil21', workspaceId: 'ws_1', status: 'completed',
    scenario_evidence: { in_draft: ['work-order.txt', 'orders.csv', 'delivery.docx'] },
    turns: [{
      index: 1, status: 'completed', sessionId: 'ses_1', messageID: 'msg_1', assistant_message_id: 'msg_a',
      started_at: 1, submitted_at: 2, first_visible_observed_at: 3, ended_at: 4,
      text: 'delivery.docx 陈默；orders.csv 420；work-order.txt MW-CUSTOM-999',
      visible_text: 'delivery.docx 陈默；orders.csv 420；work-order.txt MW-CUSTOM-999',
      tools: job.attachments.map((filePath, i) => ({ callId: 'c' + i, status: 'completed', name: 'read', input: { filePath } })),
      network: [{
        workspaceId: 'ws_1', sessionId: 'ses_1', messageID: 'msg_1', request_id: 'r1',
        method: 'POST', path: '/workspace/ws_1/mobilecoder/session/ses_1/prompt_async',
        http_status: 204, started_at: 2, operationId: 'op_' + '1'.repeat(64), operation_id_source: 'response_header',
      }],
    }],
  };
  const grade = await gradeCase(job, row);
  assert.equal(grade.business, 'passed');
  assert.equal(grade.evidence, 'complete');
});

test('inventory recurses subdirectories when expectedNames filter is provided', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-inventory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'nested'), { recursive: true });
  await writeFile(path.join(root, 'top.txt'), 'top');
  await writeFile(path.join(root, 'nested', 'deep.xlsx'), 'sheet');
  await writeFile(path.join(root, 'nested', 'ignore.tmp'), 'skip');
  const found = await inventory(root, ['deep.xlsx']);
  assert.equal(found.length, 1);
  assert.equal(found[0].name.replaceAll('\\', '/'), 'nested/deep.xlsx');
  assert.equal(found[0].sha256, hash('sheet'));
});

test('collector recovers truncated product trace registries and normalizes uppercase traceId and ISO timestamps', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-collector-truncate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const engineFile = path.join(dir, 'engine-trace-registry.ndjson');
  const modelFile = path.join(dir, 'model-trace-registry.ndjson');
  await writeFile(engineFile, '{"s":"old","r":"old","tp":"00-' + '1'.repeat(32) + '-' + '2'.repeat(16) + '-01","at":1}\n'.repeat(10));
  await writeFile(modelFile, '{"sessionId":"old","msgId":"old","modelCallId":"m0","traceId":"' + '1'.repeat(32) + '","spanId":"' + '2'.repeat(16) + '","at":1}\n'.repeat(10));
  const collector = createCollector(dir, { logFiles: [engineFile, modelFile], productTraceFiles: [engineFile, modelFile] });
  collector.setCase('SES-02', { workspaceId: 'ws_1' });
  const traceUpper = 'A'.repeat(32);
  const spanUpper = 'B'.repeat(16);
  const startedAt = Date.parse('2026-12-09T10:00:00.000Z');
  const recordIso = '2026-12-09T10:00:01.000Z';
  const endedAt = Date.parse('2026-12-09T10:00:02.000Z');
  const row = {
    case_id: 'SES-02', run_id: 'run_1', workspaceId: 'ws_1', status: 'completed',
    started_at: startedAt - 500, ended_at: endedAt + 500,
    workspace_network: [{
      workspaceId: 'ws_1', sessionId: 'ses_1', messageID: 'msg_1', request_id: 'req_1',
      method: 'POST', path: '/workspace/ws_1/mobilecoder/session/ses_1/prompt_async',
      http_status: 204, started_at: startedAt, operationId: 'op_' + 'f'.repeat(64),
      operation_id_source: 'response_header',
    }],
    turns: [{
      index: 1, status: 'completed', sessionId: 'ses_1', messageID: 'msg_1',
      assistant_message_id: 'msg_a', submitted_at: startedAt, ended_at: endedAt,
      engine_user_message_observed_at: startedAt + 100,
    }],
  };
  collector.noteRow('SES-02', row);
  // Simulate 2MB compaction truncation rewriting the registry shorter than initial offset.
  await writeFile(engineFile, JSON.stringify({ s: 'ses_1', r: 'msg_1', tp: '00-' + traceUpper + '-' + spanUpper + '-01', at: recordIso }) + '\n');
  await writeFile(modelFile, JSON.stringify({ sessionId: 'ses_1', msgId: 'msg_1', modelCallId: 'mc_1', traceId: traceUpper, spanId: spanUpper, at: recordIso }) + '\n');
  const stats = await collector.close();
  assert.ok(stats.backend.every(src => src.truncatedReset === true && !src.problem));
  const matched = collector.reconcileDesktopTraces({ case_id: 'SES-02', run_id: 'run_1' }, row);
  assert.equal(matched, 1);
  assert.equal(row.turns[0].traceId, traceUpper.toLowerCase());
  assert.equal(row.turns[0].trace_evidence.exactModelSpans.length, 1);
});

test('flowMetrics keeps pre-submit desktop failure in desktop channel and measures loopback acceptance when timestamped', () => {
  const { cases, byChannel } = summarizeFlowMetrics([
    {
      case_id: 'SES-02', status: 'timeout', workspaceId: 'ws_1',
      desktop_stages: [{ name: 'editor', status: 'timeout', elapsed_ms: 30000 }],
      turns: [
        { index: 1, status: 'completed', sessionId: 'ses_1', messageID: 'msg_1', assistant_message_id: 'msg_a1',
          submitted_at: 1000, desktop_submit_state: 'settled', engine_terminal_observed_at: 1500 },
        { index: 2, status: 'timeout', started_at: 2000, ended_at: 32000 },
      ],
    },
    {
      case_id: 'FLOW-SESSION-LOOPBACK', status: 'completed', transport: 'local', workspaceId: 'ws_2',
      turns: [{
        index: 1, status: 'completed', sessionId: 'ses_2', messageID: 'msg_2', assistant_message_id: 'msg_a2',
        submitted_at: 5000, submission_http_response_at: 5045, promptAccepted: true, ended_at: 5400,
      }],
    },
  ]);
  assert.equal(cases[0].turns[1].channel, 'desktop');
  assert.equal(byChannel.unknown, undefined);
  assert.equal(cases[1].turns[0].stages.submitToAccepted.status, 'measured');
  assert.equal(cases[1].turns[0].stages.submitToAccepted.durationMs, 45);
});

test('writeReport excludes local loopback from desktop turn table and avoids doubled Chinese periods', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-report-clean-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeReport(dir, { runId: 'r1', mode: 'run', status: 'completed' }, [{
    case_id: 'FLOW-SESSION-LOOPBACK', run_id: 'run1', status: 'completed', transport: 'local',
    turns: [{ index: 1, status: 'completed', submitted_at: 100, ended_at: 200, promptAccepted: true }],
    special: { scope: '隔离工作区服务与确定性模型。', checks: [{ label: 'a', status: 'passed' }] },
    grading: { business: 'passed', evidence: 'complete', checks: [{ label: 'a', status: 'passed' }] },
  }]);
  const markdown = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.doesNotMatch(markdown, /## 桌面回合观测/);
  assert.doesNotMatch(markdown, /。。/);
});

test('desktop report separates first visible text, final reply and route-only settlement per turn', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-report-readback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const offRoute = { renderer_confirmed: false, reason: 'route-changed' };
  const turns = [
    { desktop_reply_readback: { status: 'confirmed', assistant_id: 'a1' }, assistant_message_id: 'a1' },
    { desktop_settlement_readback: { renderer_confirmed: true } },
    { desktop_settlement_readback: offRoute, desktop_reply_readback: { status: 'unavailable' } },
    { desktop_settlement_readback: offRoute },
    { desktop_reply_readback: { status: 'timeout' } },
    { desktop_reply_readback: { status: 'confirmed', assistant_id: 'old' }, assistant_message_id: 'new' },
    { submit_channel: 'desktop-loopback-engine' },
  ].map((turn, i) => ({ index: i + 1, submitted_at: 100, first_visible_observed_at: 150, ...turn }));
  await writeReport(dir, { runId: 'r2', mode: 'run', status: 'completed' }, [{
    case_id: 'SES-02', status: 'blocked', transport: 'desktop', turns,
  }]);
  const md = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.match(md, /桌面读回超时或受阻 1 条，切页后桌面未确认 1 条/);
  const table = md.split('## 桌面回合观测')[1].split('\n## ')[0].trim().split('\n');
  const cells = line => line.split('|').map(value => value.trim());
  const columns = cells(table[0]);
  assert.ok(table.every(line => cells(line).length === columns.length));
  assert.deepEqual(table.slice(2).map(line => cells(line)[columns.indexOf('桌面最终正文确认')]),
    ['已读回', '仅确认页面空闲', '切页后未确认', '切页后未确认', '超时', '回复 ID 不一致', '—（直连引擎）']);
});

test('cleanText redacts spaced quoted secrets and secret/client_secret keys; atomicWrite persists content', async t => {
  const cleaned = cleanText('password: "my secret pass", client_secret="top secret", secret=abc123');
  assert.doesNotMatch(cleaned, /my|secret pass|top secret|abc123/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-storage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'data.txt');
  await atomicWrite(target, 'first');
  await atomicWrite(target, 'second');
  assert.equal(await readFile(target, 'utf8'), 'second');
});

test('maxFlowErrors preserves preexisting blocked status on later cases', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-max-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const datasetRoot = path.join(root, 'dataset');
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot, 'catalog.jsonl'), [
    JSON.stringify({ case_id: 'SES-01', title: 'first', source: 'mobilework-v1.1', driver: 'conversation', input: { prompt: 'hi', files: [] } }),
    JSON.stringify({ case_id: 'SES-02', title: 'second', source: 'mobilework-v1.1', driver: 'conversation', input: { prompt: 'hi', files: [] } }),
    JSON.stringify({ case_id: 'UNSUPPORTED-01', title: 'third', source: 'mobilework-v1.1', driver: 'unknown', input: { prompt: 'hi', files: [] } }),
  ].join('\n') + '\n');
  const result = await runCampaign({
    clientRoot: root, datasetRoot, outputDir: path.join(root, 'runs'),
    caseIds: ['SES-01', 'SES-02', 'UNSUPPORTED-01'],
    cdpUrl: 'http://127.0.0.1:39429', logFiles: [], connectTimeoutMs: 2000, loginTimeoutMs: 1000,
  }, {
    maxFlowErrors: 1, log: () => {},
    connect: async () => ({
      close: async () => {},
      run: async () => { throw Error('触发上限'); },
    }),
  });
  assert.equal(result.rows[0].status, 'failed');
  assert.equal(result.rows[1].status, 'cancelled');
  assert.equal(result.rows[2].status, 'blocked');
  assert.equal(result.state.flowErrorStop.cancelledBeforeStart, 1);
});

test('collector skips OPTIONS from request map/pending, tracks networkHealth, and reconciles completed turn 1 when turn 2 is blocked', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-collector-health-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const engineFile = path.join(dir, 'engine-trace-registry.ndjson');
  const modelFile = path.join(dir, 'model-trace-registry.ndjson');
  await writeFile(engineFile, '');
  await writeFile(modelFile, '');

  const collector = createCollector(dir, {
    logFiles: [engineFile, modelFile],
    productTraceFiles: [engineFile, modelFile],
  });
  collector.setCase('SES-02', { workspaceId: 'ws_1' });

  for (let i = 0; i < 20; i++) {
    collector.onEvent('Network.requestWillBeSent', {
      requestId: 'opt_' + i, timestamp: 100 + i,
      request: { url: 'http://127.0.0.1:64529/workspace/ws_1/events', method: 'OPTIONS', headers: {} },
    });
  }
  collector.onEvent('Network.requestWillBeSent', {
    requestId: 'sse_1', timestamp: 200,
    request: { url: 'http://127.0.0.1:64529/workspace/ws_1/mobilecoder/event', method: 'GET', headers: {} },
  });
  collector.onEvent('Network.requestWillBeSent', {
    requestId: 'sse_2', timestamp: 201,
    request: { url: 'http://127.0.0.1:64529/workspace/ws_2/mobilecoder/event', method: 'GET', headers: {} },
  });
  assert.equal(collector.snapshotHealth().openWorkspaceSSE,0);
  for(const requestId of ['sse_1','sse_2']) collector.onEvent('Network.responseReceived',{
    requestId,timestamp:201.5,response:{status:200,mimeType:'text/event-stream',headers:{}},
  });
  collector.onEvent('Network.requestWillBeSent', {
    requestId: 'req_409', timestamp: 202,
    request: { url: 'http://127.0.0.1:64529/workspace/ws_1/skills', method: 'GET', headers: {} },
  });
  collector.onEvent('Network.responseReceived', {
    requestId: 'req_409', timestamp: 204.5,
    response: { status: 409, headers: {} },
  });
  collector.onEvent('Network.loadingFinished', { requestId: 'req_409', timestamp: 204.5, encodedDataLength: 64 });
  collector.onEvent('Network.requestWillBeSent', {
    requestId: 'req_abort', timestamp: 205,
    request: { url: 'http://127.0.0.1:64529/workspace/ws_1/config', method: 'GET', headers: {} },
  });
  collector.onEvent('Network.loadingFailed', { requestId: 'req_abort', timestamp: 215, errorText: 'net::ERR_ABORTED', canceled: true });
  collector.onEvent('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'Failed with MW108032003 and ERR_INSUFFICIENT_RESOURCES' }] });

  const snap = collector.snapshotHealth();
  assert.equal(snap.openWorkspaceSSE, 2);
  assert.equal(snap.optionsRequests, 20);
  assert.equal(snap.http409Count, 1);

  collector.onEvent('Network.loadingFailed', { requestId: 'sse_1', timestamp: 220, errorText: 'net::ERR_ABORTED', canceled: true });
  collector.onEvent('Network.loadingFailed', { requestId: 'sse_2', timestamp: 221, errorText: 'net::ERR_ABORTED', canceled: true });

  const traceId = 'c'.repeat(32);
  const spanId = 'd'.repeat(16);
  const startedAt = Date.parse('2026-12-09T10:00:00.000Z');
  const endedAt = Date.parse('2026-12-09T10:00:05.000Z');
  const row = {
    case_id: 'SES-02', run_id: 'run_2', workspaceId: 'ws_1', status: 'blocked',
    started_at: startedAt - 500, ended_at: endedAt + 5000,
    workspace_network: [{
      workspaceId: 'ws_1', sessionId: 'ses_1', messageID: 'msg_1', request_id: 'req_prompt',
      method: 'POST', path: '/workspace/ws_1/mobilecoder/session/ses_1/prompt_async',
      http_status: 204, started_at: startedAt, operationId: 'op_' + 'e'.repeat(64),
      operation_id_source: 'response_header',
    }],
    turns: [
      { index: 1, status: 'completed', sessionId: 'ses_1', messageID: 'msg_1', assistant_message_id: 'msg_a1',
        submitted_at: startedAt, ended_at: endedAt, engine_user_message_observed_at: startedAt + 100 },
      { index: 2, status: 'blocked', reason: 'MW104030002' },
    ],
  };
  collector.noteRow('SES-02', row);
  await writeFile(engineFile, JSON.stringify({ s: 'ses_1', r: 'msg_1', tp: '00-' + traceId + '-' + spanId + '-01', at: startedAt + 500 }) + '\n');
  await writeFile(modelFile, JSON.stringify({ sessionId: 'ses_1', msgId: 'msg_1', modelCallId: 'mc_2', traceId, spanId, at: startedAt + 1000 }) + '\n');

  const stats = await collector.close();
  assert.equal(stats.openRequestsAtClose, 0);
  assert.equal(stats.pendingDropped, 0);
  assert.equal(stats.networkHealth.optionsRequests, 20);
  assert.equal(stats.networkHealth.maxConcurrentWorkspaceSSE, 2);
  assert.equal(stats.networkHealth.http409Count, 1);
  assert.equal(stats.networkHealth.errInsufficientResourcesCount, 1);
  assert.equal(stats.networkHealth.mwErrorCodes.MW108032003, 1);

  const matched = collector.reconcileDesktopTraces({ case_id: 'SES-02', run_id: 'run_2' }, row);
  assert.equal(matched, 1);
  assert.equal(row.turns[0].traceId, traceId);
  assert.equal(row.turns[1].traceId, undefined);
});

test('flowMetrics recognizes isolated-engine turns with callId tools and caps timeout-aborted turns at turn.ended_at', () => {
  const { cases, byChannel } = summarizeFlowMetrics([
    {
      case_id: 'MOD-07', status: 'completed',
      turns: [{
        index: 1, status: 'completed', source: 'isolated-engine',
        sessionId: 'ses_iso', messageID: 'msg_iso', assistantId: 'msg_a_iso',
        started_at: 1000, ended_at: 3500,
        tools: [{ name: 'read', callId: 'call_1', status: 'completed', owner_sessionId: 'ses_iso', owner_messageID: 'msg_iso' }],
      }],
    },
    {
      case_id: 'OPS-C09', status: 'timeout', transport: 'desktop', workspaceId: 'ws_1',
      turns: [{
        index: 1, status: 'timeout', sessionId: 'ses_1', messageID: 'msg_1', assistant_message_id: 'msg_a1',
        submitted_at: 10000, ended_at: 610000, stop_requested: true,
        engine_terminal_observed_at: 734000, engine_error: true, reason: 'MessageAbortedError',
      }],
    },
  ]);
  assert.equal(cases[0].turns[0].channel, 'isolated-engine');
  assert.equal(cases[0].turns[0].stages.submitToAccepted.status, 'not-applicable');
  assert.equal(cases[0].turns[0].stages.submitToEngineTerminal.status, 'measured');
  assert.equal(cases[0].turns[0].stages.submitToEngineTerminal.durationMs, 2500);
  assert.equal(cases[0].turns[0].toolCalls.observedCount, 1);
  assert.equal(cases[0].turns[0].toolCalls.unboundEntries, 0);
  assert.equal(byChannel.unknown, undefined);

  assert.equal(cases[1].turns[0].stages.submitToEngineTerminal.status, 'failed');
  assert.equal(cases[1].turns[0].stages.submitToEngineTerminal.reason, 'turn-timeout-aborted');
  assert.equal(cases[1].turns[0].stages.submitToEngineTerminal.durationMs, 600000);
});

test('writeReport renders networkHealth summary and env_load_at_start backlog warning', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-report-health-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeReport(dir, {
    runId: 'r_health', mode: 'run', status: 'completed',
    capture: {
      networkHealth: {
        totalRequests: 100, optionsRequests: 40, optionsRatioPct: 40,
        maxConcurrentWorkspaceSSE: 5, http409Count: 7, errAbortedCount: 12,
        errInsufficientResourcesCount: 3, mwErrorCodes: { MW108032003: 2 },
        slowestRoutes: [{ route: 'GET /workspace/:id/events', count: 10, p50Ms: 4200, p95Ms: 9800, maxMs: 11000 }],
      },
    },
  }, [{
    case_id: 'OPS-C09', run_id: 'run1', status: 'completed',
    env_load_at_start: { openWorkspaceSSE: 4, openRequests: 12, errInsufficientResourcesCount: 0 },
    turns: [{ index: 1, status: 'completed', source: 'isolated-engine', sessionId: 's1', messageID: 'm1', assistant_message_id: 'a1', started_at: 100, ended_at: 200 }],
    grading: { business: 'passed', evidence: 'complete', checks: [{ label: 'a', status: 'passed' }] },
  }]);
  const markdown = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.match(markdown, /## 客户端网络健康/);
  assert.match(markdown, /40%/);
  assert.match(markdown, /MW108032003×2/);
  assert.match(markdown, /起跑时已有客户端连接积压的用例：OPS-C09/);
  assert.match(markdown, /独立引擎/);
});

test('campaign wraps bare case deadline timeout with stage context and skips post-loop recheck without recoverable late reply', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-campaign-timeout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const datasetRoot = path.join(root, 'dataset');
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot, 'catalog.jsonl'),
    JSON.stringify({ case_id: 'OPS-C20', title: 'last-case', source: 'mobilework-v1.1', driver: 'conversation', input: { prompt: 'hi', files: [] } }) + '\n');
  let recheckCalls = 0;
  const result = await runCampaign({
    clientRoot: root, datasetRoot, outputDir: path.join(root, 'runs'),
    caseIds: ['OPS-C20'], caseTimeoutSeconds: 1,
    cdpUrl: 'http://127.0.0.1:39431', logFiles: [], connectTimeoutMs: 2000, loginTimeoutMs: 1000,
  }, {
    log: () => {},
    connect: async () => ({
      close: async () => {},
      recheckPending: async () => { recheckCalls++; return false; },
      run: async (_job, row, { signal }) => {
        row.desktop_stages = [{ name: 'engine-and-desktop-reply', status: 'running', elapsed_ms: null }];
        row.turns.push({ index: 1, status: 'running', submitted_at: Date.now() });
        row.desktop_transition_guard = { status: 'unresolved', reason: 'DESKTOP_REPLY_ROUTE_CHANGED', turnIndex: 1 };
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    }),
  });
  assert.equal(result.rows[0].status, 'timeout');
  assert.match(result.rows[0].reason, /用例达到 1s 时限超时（阶段：engine-and-desktop-reply）/);
  assert.equal(recheckCalls, 0);
});

test('collector isolates background workspace traffic, excludes SSE from slowestRoutes, keeps readable route names, and reports traceModelCalls', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-collector-bg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const engineFile = path.join(dir, 'engine-trace-registry.ndjson');
  const modelFile = path.join(dir, 'model-trace-registry.ndjson');
  await writeFile(engineFile, '');
  await writeFile(modelFile, '');

  const collector = createCollector(dir, {
    logFiles: [engineFile, modelFile],
    productTraceFiles: [engineFile, modelFile],
  });
  collector.noteExistingWorkspaces({ total: 116, qaCount: 114, existingIds: ['ws_old_1', 'ws_old_2'] });
  collector.setCase('OPS-C03', { workspaceId: 'ws_cur' });

  // Background traffic from historical QA workspaces must not pile into pending or openRequests.
  for (let i = 0; i < 30; i++) {
    collector.onEvent('Network.requestWillBeSent', {
      requestId: 'bg_' + i, timestamp: 100 + i,
      request: { url: 'http://127.0.0.1:64529/workspace/ws_old_1/deliverables-summary', method: 'GET', headers: {} },
    });
    collector.onEvent('Network.loadingFailed', { requestId: 'bg_' + i, timestamp: 110 + i, errorText: 'net::ERR_ABORTED', canceled: true });
  }
  // SSE response must not appear in slowestRoutes, while /provider and /snapshot keep readable names.
  collector.onEvent('Network.requestWillBeSent', {
    requestId: 'sse_cur', timestamp: 200,
    request: { url: 'http://127.0.0.1:64529/workspace/ws_cur/mobilecoder/event', method: 'GET', headers: {} },
  });
  collector.onEvent('Network.responseReceived', { requestId: 'sse_cur', timestamp: 215, response: { status: 200, headers: {} } });
  collector.onEvent('Network.loadingFailed', { requestId: 'sse_cur', timestamp: 220, errorText: 'net::ERR_ABORTED', canceled: true });

  collector.onEvent('Network.requestWillBeSent', {
    requestId: 'prov_1', timestamp: 201,
    request: { url: 'http://127.0.0.1:64529/workspace/ws_cur/mobilecoder/provider', method: 'GET', headers: {} },
  });
  collector.onEvent('Network.responseReceived', { requestId: 'prov_1', timestamp: 204, response: { status: 200, headers: {} } });
  collector.onEvent('Network.loadingFinished', { requestId: 'prov_1', timestamp: 204, encodedDataLength: 100 });

  // Reconcile trace where engine and model share traceId but have distinct parent/child spanIds.
  const traceId = '1'.repeat(32);
  const startedAt = Date.parse('2026-12-12T04:00:00.000Z');
  const endedAt = Date.parse('2026-12-12T04:00:05.000Z');
  const row = {
    case_id: 'OPS-C03', run_id: 'run_bg', workspaceId: 'ws_cur', status: 'completed',
    started_at: startedAt - 500, ended_at: endedAt + 500,
    workspace_network: [{
      workspaceId: 'ws_cur', sessionId: 'ses_cur', messageID: 'msg_cur', request_id: 'req_p',
      method: 'POST', path: '/workspace/ws_cur/mobilecoder/session/ses_cur/prompt_async',
      http_status: 204, started_at: startedAt, operationId: 'op_' + 'a'.repeat(64),
      operation_id_source: 'response_header',
    }],
    turns: [{
      index: 1, status: 'completed', sessionId: 'ses_cur', messageID: 'msg_cur', assistant_message_id: 'msg_a',
      submitted_at: startedAt, ended_at: endedAt, engine_user_message_observed_at: startedAt + 100,
    }],
  };
  collector.noteRow('OPS-C03', row);
  await writeFile(engineFile, JSON.stringify({ s: 'ses_cur', r: 'msg_cur', tp: '00-' + traceId + '-' + '2'.repeat(16) + '-01', at: startedAt + 500 }) + '\n');
  await writeFile(modelFile, JSON.stringify({ sessionId: 'ses_cur', msgId: 'msg_cur', modelCallId: 'mc_a', traceId, spanId: '3'.repeat(16), at: startedAt + 1000 }) + '\n');

  const stats = await collector.close();
  assert.equal(stats.pendingDropped, 0);
  assert.equal(stats.unmatched, 0);
  assert.equal(stats.openRequestsAtClose, 0);
  assert.equal(stats.networkHealth.backgroundTraffic.requests, 30);
  assert.equal(stats.networkHealth.backgroundTraffic.errAbortedCount, 30);
  assert.equal(stats.networkHealth.existingWorkspaces.qaCount, 114);
  assert.ok(!stats.networkHealth.slowestRoutes.some(r => r.route.includes('/mobilecoder/event')));
  assert.ok(stats.networkHealth.slowestRoutes.some(r => r.route === 'GET /workspace/:id/mobilecoder/provider'));

  const matched = collector.reconcileDesktopTraces({ case_id: 'OPS-C03', run_id: 'run_bg' }, row);
  assert.equal(matched, 1);
  assert.equal(row.turns[0].trace_evidence.traceModelCalls, 1);
  assert.equal(row.turns[0].trace_evidence.exactModelSpans.length, 0);
});

test('flowMetrics marks stalled-approval aborts cleanly and writeReport warns on >10 historical QA workspaces', async t => {
  const { cases } = summarizeFlowMetrics([{
    case_id: 'OPS-C03', status: 'failed', transport: 'desktop', workspaceId: 'ws_1',
    turns: [{
      index: 1, status: 'failed', sessionId: 'ses_1', messageID: 'msg_1', assistant_message_id: 'msg_a1',
      submitted_at: 1000, ended_at: 190000, engine_terminal_observed_at: 189000, engine_error: true,
      stalled_approval: { requestId: 'per_1', detected_at: 140000, elapsed_ms: 34000 },
    }],
  }]);
  assert.equal(cases[0].turns[0].stages.submitToEngineTerminal.reason, 'permission-auto-resolve-stalled');
  assert.equal(cases[0].turns[0].stages.submitToEngineTerminal.durationMs, 139000);
  assert.equal(cases[0].turns[0].stages.engineTerminalToDesktopReadback.status, 'not-applicable');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-report-bg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeReport(dir, {
    runId: 'r_bg', mode: 'run', status: 'completed',
    workspaceInventory: { total: 116, qaCount: 114 },
    capture: {
      networkHealth: {
        totalRequests: 500, optionsRequests: 200, optionsRatioPct: 40,
        maxConcurrentWorkspaceSSE: 2, http409Count: 5, errAbortedCount: 30,
        errInsufficientResourcesCount: 0, mwErrorCodes: {},
        backgroundTraffic: { requests: 400, http409Count: 4, errAbortedCount: 28 },
        slowestRoutes: [],
      },
    },
  }, []);
  const md = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.match(md, /已累计 114 个历史 QA 测试工作区/);
  assert.match(md, /其中历史非本批次工作区背景流量：请求 400 次/);
  assert.match(md, /以下为整个客户端窗口的全量统计/);
});

test('maybeAssistStalledApproval enforces all safety gates and clicks at most once per requestId', async t => {
  const wsDir = await mkdtemp(path.join(os.tmpdir(), 'mw-assist-ws-'));
  t.after(() => rm(wsDir, { recursive: true, force: true }));
  const insideFile = path.join(wsDir, 'output', 'report.md');
  const outsideFile = path.join(os.tmpdir(), 'outside-secret.txt');

  let evalCalls = 0;
  const mockClient = {
    async send(method) {
      if (method === 'Runtime.evaluate') {
        evalCalls++;
        return { result: { value: { status: 'clicked', label: '允许一次', clicked_at: 123456, visible_target: insideFile } } };
      }
      return {};
    },
  };
  const makeContext = ({ approvalAssist = true, permissionMode = 'full', scenarioId = null, patterns = [insideFile], toolStatus = 'running' } = {}) => ({
    approvalAssist,
    job: { case_id: 'OPS-C03', permission_mode: permissionMode, scenario_id: scenarioId, workspace: wsDir, input_dir: wsDir, output_dir: path.join(wsDir, 'output') },
    ws: { id: 'ws_1', path: wsDir },
    client: mockClient,
    signal: new AbortController().signal,
    save: async () => {},
    readEngine: async route => {
      if (route === '/session/ses_1') return { id: 'ses_1', directory: wsDir };
      if (route.startsWith('/permission')) {
        return [{ id: 'per_1', sessionID: 'ses_1', permission: 'write', patterns, tool: { callID: 'call_1', messageID: 'msg_a1' } }];
      }
      if (route === '/session/ses_1/message') {
        return [{ info: { id: 'msg_a1', role: 'assistant', sessionID: 'ses_1', parentID: 'msg_u1' }, parts: [{ type: 'tool', callID: 'call_1', tool: 'write', state: { status: toolStatus } }] }];
      }
      return null;
    },
  });

  const failedAttempts = [{ canceled: true, httpStatus: null, startedAt: 1000 }];
  const pending = { requestId: 'per_1', elapsedMs: 3500 };

  // 1. Default strict mode (approvalAssist: false) must never click.
  const turnDefault = { index: 1, messageID: 'msg_u1' };
  assert.equal(await maybeAssistStalledApproval(makeContext({ approvalAssist: false }), 'ses_1', turnDefault, pending, failedAttempts), null);
  assert.equal(evalCalls, 0);

  // 2. Default permission_mode or explicit deny scenario must never click.
  assert.equal(await maybeAssistStalledApproval(makeContext({ permissionMode: 'default' }), 'ses_1', { index: 1, messageID: 'msg_u1' }, pending, failedAttempts), null);
  assert.equal(await maybeAssistStalledApproval(makeContext({ scenarioId: 'permission-deny' }), 'ses_1', { index: 1, messageID: 'msg_u1' }, pending, failedAttempts), null);
  assert.equal(evalCalls, 0);

  // 3. Out-of-workspace file pattern must be rejected.
  assert.equal(await maybeAssistStalledApproval(makeContext({ patterns: [outsideFile] }), 'ses_1', { index: 1, messageID: 'msg_u1' }, pending, failedAttempts), null);
  assert.equal(evalCalls, 0);

  // 4. Already-errored tool call must be rejected.
  assert.equal(await maybeAssistStalledApproval(makeContext({ toolStatus: 'error' }), 'ses_1', { index: 1, messageID: 'msg_u1' }, pending, failedAttempts), null);
  assert.equal(evalCalls, 0);

  // 5. Valid stalled full-access approval clicks once, records metadata, and refuses duplicate clicks.
  const turnAssist = { index: 1, messageID: 'msg_u1' };
  const first = await maybeAssistStalledApproval(makeContext(), 'ses_1', turnAssist, pending, failedAttempts);
  assert.equal(first?.assisted, true);
  assert.equal(first?.clickStatus, 'clicked');
  assert.equal(evalCalls, 1);
  assert.equal(turnAssist.approval_assists.length, 1);
  assert.equal(turnAssist.approval_assists[0].tool, 'write');
  assert.equal(turnAssist.approval_assists[0].triggerReason, '自动审批请求失败/取消');

  const second = await maybeAssistStalledApproval(makeContext(), 'ses_1', turnAssist, pending, failedAttempts);
  assert.equal(second, null);
  assert.equal(evalCalls, 1);
});

test('approval-assisted case preserves strictPassed=false and reports all 5 independent metrics', async t => {
  const assistedRow = {
    case_id: 'OPS-C03', run_id: 'r1', status: 'completed', transport: 'desktop',
    started_at: 1000, ended_at: 5000,
    turns: [{
      index: 1, status: 'completed',
      approval_assists: [{
        requestId: 'per_1', permission: 'write', tool: 'write',
        triggerReason: '自动审批请求失败/取消', clickStatus: 'clicked',
      }],
    }],
    grading: { business: 'passed', evidence: 'complete', checks: [{ label: '产物核验', status: 'passed' }] },
  };
  const cleanRow = {
    case_id: 'SES-01', run_id: 'r1', status: 'completed', transport: 'desktop',
    started_at: 6000, ended_at: 8000,
    turns: [{ index: 1, status: 'completed' }],
    grading: { business: 'passed', evidence: 'complete', checks: [{ label: '对话核验', status: 'passed' }] },
  };

  assert.equal(hasApprovalAssist(assistedRow), true);
  assert.equal(hasAutoApprovalFailure(assistedRow), true);
  assert.equal(passesStrictCase(assistedRow), false);
  assert.equal(passesStrictCase(cleanRow), true);

  const presentedAssisted = present(assistedRow);
  assert.equal(presentedAssisted.flowCompleted, true);
  assert.equal(presentedAssisted.businessPassed, true);
  assert.equal(presentedAssisted.autoApprovalPassed, false);
  assert.equal(presentedAssisted.approvalAssisted, true);
  assert.equal(presentedAssisted.strictPassed, false);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-report-assist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeReport(dir, { runId: 'r_assist', mode: 'run', status: 'completed', approvalAssist: true }, [assistedRow, cleanRow]);
  const runJson = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8'));
  assert.equal(runJson.counts.flowCompleted, 2);
  assert.equal(runJson.counts.businessPassed, 2);
  assert.equal(runJson.counts.autoApprovalPassed, 1);
  assert.equal(runJson.counts.autoApprovalFailed, 1);
  assert.equal(runJson.counts.approvalAssisted, 1);
  assert.equal(runJson.counts.strictPassed, 1);

  const md = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.match(md, /已启用审批辅助模式（--approval-assist）/);
  assert.match(md, /## 审批辅助接管/);
  assert.match(md, /OPS-C03.*per_1.*write.*自动审批请求失败\/取消.*clicked.*是.*通过.*不通过/);
});

test('stripProductAigcMarkdown excludes product AIGC frontmatter and footer without hiding >500-char body or user frontmatter', () => {
  const body = '# 处置复盘\n' + '复盘正文测试内容。'.repeat(40);
  const withAigc = [
    '---',
    'AIGC:',
    "  Label: '1'",
    "  ContentProducer: '中移九天人工智能科技（北京）有限公司'",
    "  ProduceID: '724df63b-31cb-44eb-9709-d06a3007b047'",
    "  ReservedCode1: '1.0'",
    "  ContentPropagator: '中移九天人工智能科技（北京）有限公司'",
    "  PropagateID: '35b55fb8-c3f8-49a4-9bdc-7b020987e84c'",
    "  ReservedCode2: ''",
    '---',
    body,
    '',
    '> MobileWork AI生成',
  ].join('\n');
  const rawChars = Array.from(withAigc.replace(/\s+/g, '')).length;
  const strippedChars = Array.from(stripProductAigcMarkdown(withAigc).replace(/\s+/g, '')).length;
  const expectedBodyChars = Array.from(body.replace(/\s+/g, '')).length;
  assert.ok(rawChars > 500);
  assert.equal(strippedChars, expectedBodyChars);
  assert.ok(strippedChars <= 500);

  // User-authored non-AIGC frontmatter must NOT be stripped.
  const userFrontmatter = '---\ntitle: 人工复盘\n---\n' + body;
  assert.equal(stripProductAigcMarkdown(userFrontmatter), userFrontmatter);

  // Body over 500 chars still exceeds 500 after stripping AIGC.
  const overLimit = withAigc.replace(body, '# 处置复盘\n' + '超长正文内容。'.repeat(80));
  assert.ok(Array.from(stripProductAigcMarkdown(overLimit).replace(/\s+/g, '')).length > 500);
});

test('retry recovery helpers match same-session replay turns, block premature transitions, and measure tool progress', () => {
  assert.equal(isRetryableEngineError({ name: 'APIError', data: { isRetryable: true, metadata: { code: 'ECONNRESET' } } }), true);
  assert.equal(isRetryableEngineError({ name: 'APIError', data: { message: 'Invalid API key', isRetryable: false } }), false);

  const messages = [
    { info: { id: 'msg_1', role: 'user', sessionID: 'ses_1', time: { created: 1000 } }, parts: [{ type: 'text', text: '同步日历状态' }] },
    { info: { id: 'msg_a1', role: 'assistant', sessionID: 'ses_1', parentID: 'msg_1', error: { name: 'APIError', data: { isRetryable: true } }, time: { completed: 5000 } }, parts: [] },
    { info: { id: 'msg_2', role: 'user', sessionID: 'ses_1', time: { created: 6300 } }, parts: [{ type: 'text', text: '同步日历状态' }] },
    { info: { id: 'msg_a2', role: 'assistant', sessionID: 'ses_1', parentID: 'msg_2', time: { created: 6400 } }, parts: [{ type: 'tool', callID: 'c1', state: { status: 'completed' } }] },
  ];
  const turn = { sessionId: 'ses_1', messageID: 'msg_1' };

  const found = findRetryRecoveryUser(messages, 'ses_1', 'msg_1', '同步日历状态', 5000);
  assert.equal(found?.info?.id, 'msg_2');
  assert.equal(findRetryRecoveryUser(messages, 'ses_1', 'msg_1', '完全不同的问题', 5000), null);

  // Recovery turn is still running -> transition guard must NOT resolve.
  assert.equal(hasActiveLaterSessionTurn(messages, turn), true);
  // Once recovery turn finishes -> transition guard may proceed.
  messages[3].info.time.completed = 9000;
  messages[3].info.finish = 'stop';
  assert.equal(hasActiveLaterSessionTurn(messages, turn), false);

  const progress = turnProgressFingerprint(messages, { sessionId: 'ses_1', messageID: 'msg_2' });
  assert.deepEqual(progress, { assistantCount: 1, completedTools: 1, replyChars: 0 });
});

test('campaign wraps bare AbortError timeout with stage + pending question and extends lateRecovery only on progress', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-abort-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const datasetRoot = path.join(root, 'dataset');
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot, 'catalog.jsonl'), [
    JSON.stringify({ case_id: 'SES-01', title: 'first', source: 'mobilework-v1.1', driver: 'conversation', input: { prompt: 'hi', files: [] } }),
    JSON.stringify({ case_id: 'SES-02', title: 'second', source: 'mobilework-v1.1', driver: 'conversation', input: { prompt: 'hi2', files: [] } }),
  ].join('\n') + '\n');

  let rechecks = 0;
  const result = await runCampaign({
    clientRoot: root, datasetRoot, outputDir: path.join(root, 'runs'),
    caseIds: ['SES-01', 'SES-02'], caseTimeoutSeconds: 1,
    cdpUrl: 'http://127.0.0.1:39431', logFiles: [], connectTimeoutMs: 2000, loginTimeoutMs: 1000,
  }, {
    log: () => {}, lateRecoveryTimeoutMs: 120, lateRecoveryMaxMs: 500, lateRecoveryPollMs: 40,
    connect: async () => ({
      close: async () => {},
      run: async (job, row, { signal }) => {
        if (job.case_id === 'SES-01') {
          const submittedAt = Date.now() - 500;
          row.workspaceId = 'ws_1';
          row.workspace = job.workspace;
          row.output_dir = job.output_dir;
          row.desktop_stages = [{ name: 'engine-and-desktop-reply', status: 'cancelled', elapsed_ms: 1000 }];
          row.workspace_network = [{
            request_id: 'req_1', workspaceId: 'ws_1', method: 'POST',
            path: '/workspace/ws_1/mobilecoder/session/ses_1/prompt_async',
            http_status: 204, started_at: submittedAt + 20, sessionId: 'ses_1', messageID: 'msg_1',
          }];
          row.turns = [{
            index: 1, status: 'running', sessionId: 'ses_1', messageID: 'msg_1',
            submit_request_id: 'req_1', submitted_at: submittedAt, submission_http_status: 204,
            engine_user_message_observed_at: submittedAt + 50, desktop_submit_state: 'attempted',
            pending_question: { callID: 'call_q1', detected_at: Date.now() },
          }];
          await new Promise((_, reject) => signal.addEventListener('abort', () => {
            reject(Object.assign(Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
          }, { once: true }));
        }
      },
      reconcileTransition: async (job, row) => {
        rechecks++;
        if (rechecks <= 3) {
          row.desktop_transition_guard.last_progress = { assistantCount: 1, completedTools: rechecks * 2, replyChars: 0 };
          return false;
        }
        return true;
      },
    }),
  });

  const first = result.rows[0];
  assert.equal(first.status, 'timeout');
  assert.equal(first.desktop_stages[0].status, 'timeout');
  assert.match(first.error.message, /用例达到 1s 时限超时（阶段：engine-and-desktop-reply）（等待追问输入）/);
  assert.ok(rechecks >= 4, 'expected dynamic progress extension to keep rechecking until resolved');
  assert.equal(first.desktop_transition_guard.status, 'resolved');
});

test('passesStrictCase allows confirmed first-option question assist, rejects failed/unconfirmed/ambiguous/timed-out questions, and reports questionAssisted', async t => {
  const baseRow = (turns) => ({
    case_id: 'SES-01', run_id: 'r_q', status: 'completed', transport: 'desktop',
    started_at: 1000, ended_at: 2000, turns,
    grading: { business: 'passed', evidence: 'complete', checks: [{ label: '核验', status: 'passed' }] },
  });

  const clean = baseRow([{ index: 1, status: 'completed' }]);
  assert.equal(hasQuestionAssist(clean), false);
  assert.equal(hasQuestionFailure(clean), false);
  assert.equal(passesStrictCase(clean), true);

  const confirmed = baseRow([{
    index: 1, status: 'completed',
    question_events: [{ questionId: 'que_1', callID: 'c1', status: 'completed', first_option: { status: 'confirmed', submitted_at: 1200, http_status: 200 } }],
  }]);
  assert.equal(hasQuestionAssist(confirmed), true);
  assert.equal(hasQuestionFailure(confirmed), false);
  assert.equal(passesStrictCase(confirmed), true);

  for (const badStatus of ['failed', 'unconfirmed', 'ambiguous', 'waiting']) {
    const bad = baseRow([{
      index: 1, status: 'completed',
      question_events: [{ questionId: 'que_2', callID: 'c2', status: 'completed', first_option: { status: badStatus, submitted_at: 1200 } }],
    }]);
    assert.equal(hasQuestionFailure(bad), true, 'expected failure for ' + badStatus);
    assert.equal(passesStrictCase(bad), false, 'expected strictPassed=false for ' + badStatus);
  }

  const timedOut = baseRow([{
    index: 1, status: 'completed',
    question_timeout: { source: 'question', seconds: 60, at: 1500 },
    question_events: [{ questionId: 'que_3', callID: 'c3', status: 'completed', timed_out_at: 1500 }],
  }]);
  assert.equal(hasQuestionFailure(timedOut), true);
  assert.equal(passesStrictCase(timedOut), false);

  const toolError = baseRow([{
    index: 1, status: 'completed',
    question_events: [{ questionId: 'que_4', callID: 'c4', status: 'error', first_option: { status: 'confirmed', submitted_at: 1200 } }],
  }]);
  assert.equal(hasQuestionFailure(toolError), true);
  assert.equal(passesStrictCase(toolError), false);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-report-question-strict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeReport(dir, { runId: 'r_q', mode: 'run', status: 'completed' }, [clean, confirmed, timedOut]);
  const runJson = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8'));
  assert.equal(runJson.counts.questionAssisted, 1);
  assert.equal(runJson.counts.strictPassed, 2);
  assert.equal(runJson.cases[1].questionAssisted, true);
  assert.equal(runJson.cases[1].strictPassed, true);
  assert.equal(runJson.cases[2].strictPassed, false);
  const md = await readFile(path.join(dir, '报告.md'), 'utf8');
  assert.match(md, /追问自动首项 1 条/);
});

test('campaign settles accepted last case after DESKTOP_REPLY_ROUTE_CHANGED and warns on missing model-proxy preflight', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-last-route-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const datasetRoot = path.join(root, 'dataset');
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot, 'catalog.jsonl'), [
    JSON.stringify({ case_id: 'SES-01', title: 'last desktop', source: 'mobilework-v1.1', driver: 'conversation', input: { prompt: 'hi', files: [] } }),
    JSON.stringify({ case_id: 'MOD-07', title: 'proxy case', source: 'mobilework-v1.1', driver: 'scenario', input: { prompt: 'hi', files: [] } }),
  ].join('\n') + '\n');

  // 1. Plan mode with MOD-07 emits MODEL_PROXY_PREFLIGHT_MISSING warning.
  const planRes = await runCampaign({
    clientRoot: root, datasetRoot, outputDir: path.join(root, 'runs-plan'),
    caseIds: ['MOD-07'], cdpUrl: 'http://127.0.0.1:39432', logFiles: [],
    connectTimeoutMs: 2000, loginTimeoutMs: 1000,
  }, { mode: 'plan', log: () => {} });
  assert.ok(planRes.state.preflightWarnings?.some(w => w.code === 'MODEL_PROXY_PREFLIGHT_MISSING' && w.cases.includes('MOD-07')));
  const planMd = await readFile(path.join(planRes.state.output, '报告.md'), 'utf8');
  assert.match(planMd, /前置提示：MOD-07 依赖客户端本地模型代理端口/);

  // 2. Last case interrupted by DESKTOP_REPLY_ROUTE_CHANGED still gets post-loop settlement recheck.
  let recheckCalls = 0;
  const runRes = await runCampaign({
    clientRoot: root, datasetRoot, outputDir: path.join(root, 'runs-last'),
    caseIds: ['SES-01'], cdpUrl: 'http://127.0.0.1:39433', logFiles: [],
    connectTimeoutMs: 2000, loginTimeoutMs: 1000,
  }, {
    log: () => {}, lateRecoveryTimeoutMs: 200, lateRecoveryPollMs: 20,
    connect: async () => ({
      close: async () => {},
      run: async (job, row) => {
        const submittedAt = Date.now() - 200;
        row.workspaceId = 'ws_last';
        row.workspace = job.workspace;
        row.output_dir = job.output_dir;
        row.workspace_network = [{
          request_id: 'req_last', workspaceId: 'ws_last', method: 'POST',
          path: '/workspace/ws_last/mobilecoder/session/ses_last/prompt_async',
          http_status: 204, started_at: submittedAt + 10, response_at: submittedAt + 30,
          sessionId: 'ses_last', messageID: 'msg_last',
        }];
        row.turns = [{
          index: 1, status: 'running', sessionId: 'ses_last', messageID: 'msg_last',
          submit_request_id: 'req_last', submitted_at: submittedAt, submission_http_status: 204,
          engine_user_message_observed_at: submittedAt + 40, desktop_submit_state: 'attempted',
          first_visible_observed_at: submittedAt + 50,
        }];
        throw Object.assign(Error('已离开原测试会话，停止读取本轮桌面正文'), { blocked: true, code: 'DESKTOP_REPLY_ROUTE_CHANGED' });
      },
      reconcileTransition: async (_job, row) => {
        recheckCalls++;
        const settledAt = Date.now() + 5000;
        row.turns[0].desktop_submit_state = 'settled';
        row.turns[0].ended_at = settledAt;
        row.turns[0].desktop_settlement_readback = { assistant_id: 'msg_a_last', finish: 'stop', engine_error: false, renderer_confirmed: false, reason: 'route-changed' };
        return true;
      },
    }),
  });
  assert.equal(recheckCalls, 1);
  assert.equal(runRes.rows[0].desktop_transition_guard.status, 'resolved');
  assert.equal(runRes.rows[0].turns[0].desktop_settlement_readback.renderer_confirmed, false);
  assert.ok(runRes.rows[0].ended_at >= runRes.rows[0].turns[0].ended_at);
  assert.ok(Number.isFinite(runRes.rows[0].interrupted_at));
  const lastRunJson = JSON.parse(await readFile(path.join(runRes.state.output, 'run.json'), 'utf8'));
  assert.equal(lastRunJson.counts.desktopRouteUnconfirmed, 1);
  assert.equal(lastRunJson.cases[0].desktopRouteUnconfirmed, true);
  assert.equal(lastRunJson.cases[0].strictPassed, false);
  const md = await readFile(path.join(runRes.state.output, '报告.md'), 'utf8');
  assert.match(md, /桌面读回超时或受阻 0 条，切页后桌面未确认 1 条/);
  assert.match(md, /脚本首见正文 \| .*\| 桌面最终正文确认/);
  assert.match(md, /已补读终态 .*\| 已观察 \| .*\| 切页后未确认 \|/);
  assert.match(md, /SES-01 \| 1 \| 仅引擎已结算/);
});

test('observeFailedAttempt falls back to original worker EPERM when retry-now 202 is superseded by 404', async () => {
  const submittedAt = 1_000_000;
  const turn = {
    index: 1, sessionId: 'ses_fil', messageID: 'msg_fil', submit_request_id: 'req_1',
    submitted_at: submittedAt, submission_http_status: 204, engine_user_message_observed_at: submittedAt + 100,
    desktop_submit_state: 'attempted',
  };
  const requests = [
    { request_id: 'req_1', workspaceId: 'ws_1', method: 'POST', path: '/workspace/ws_1/mobilecoder/session/ses_fil/prompt_async',
      http_status: 204, started_at: submittedAt + 20, response_at: submittedAt + 50, sessionId: 'ses_fil', messageID: 'msg_fil' },
    { request_id: 'req_r1', workspaceId: 'ws_1', method: 'POST', path: '/workspace/ws_1/run-recovery/ses_fil/msg_fil/retry-now',
      http_status: 202, started_at: submittedAt + 5000, response_at: submittedAt + 5050 },
    { request_id: 'req_r2', workspaceId: 'ws_1', method: 'POST', path: '/workspace/ws_1/run-recovery/ses_fil/msg_fil/retry-now',
      http_status: 404, started_at: submittedAt + 6000, response_at: submittedAt + 6020 },
  ];
  const surface = { pending: null, stopped: true, failure: { code: 'MW103050001', identity: 'sessionFailed', resend: true } };
  const readFailure = async (_turn, cutoff) => ({
    worker: cutoff <= submittedAt + 1000 ? { requestId: 'wk_1', startedAt: submittedAt + 200, code: 'EPERM', operation: 'session-storage-rename' } : null,
    snapshot: { session: { id: 'ses_fil' }, status: { type: 'idle' }, messages: [{ info: { id: 'msg_fil', role: 'user', sessionID: 'ses_fil' } }] },
  });
  const signal = new AbortController().signal;
  // First poll after 202->404 starts the 15s grace window without prematurely falling back.
  assert.equal(await observeFailedAttempt({ turn, workspaceId: 'ws_1', requests, surface, readFailure, save: async () => {}, signal }), false);
  assert.equal(turn.failure_candidate, undefined);
  assert.ok(Number.isFinite(turn.recovery_404_since));
  // Advance 14s, then a second 202->404 pair arrives -> grace window MUST reset and NOT fall back early!
  turn.recovery_404_since -= 14_000;
  requests.push(
    { request_id: 'req_r3', workspaceId: 'ws_1', method: 'POST', path: '/workspace/ws_1/run-recovery/ses_fil/msg_fil/retry-now',
      http_status: 202, started_at: submittedAt + 14_000, response_at: submittedAt + 14_050 },
    { request_id: 'req_r4', workspaceId: 'ws_1', method: 'POST', path: '/workspace/ws_1/run-recovery/ses_fil/msg_fil/retry-now',
      http_status: 404, started_at: submittedAt + 14_100, response_at: submittedAt + 14_120 },
  );
  assert.equal(await observeFailedAttempt({ turn, workspaceId: 'ws_1', requests, surface, readFailure, save: async () => {}, signal }), false);
  assert.equal(turn.failure_candidate, undefined);
  assert.equal(turn.recovery_404_key, 'req_r3:req_r4');
  // Even 5s later (19s since first 404, only 5s since second 404), must still wait!
  turn.recovery_404_since -= 5_000;
  assert.equal(await observeFailedAttempt({ turn, workspaceId: 'ws_1', requests, surface, readFailure, save: async () => {}, signal }), false);
  assert.equal(turn.failure_candidate, undefined);
  // After full 15s since the latest 202->404 pair, falls back to original EPERM worker failure.
  turn.recovery_404_since -= 11_000;
  assert.equal(await observeFailedAttempt({ turn, workspaceId: 'ws_1', requests, surface, readFailure, save: async () => {}, signal }), false);
  assert.equal(turn.failure_candidate?.worker?.code, 'EPERM');
  // Simulate 2s quiet window elapsed.
  turn.failure_candidate.observedAt -= 2500;
  assert.equal(await observeFailedAttempt({ turn, workspaceId: 'ws_1', requests, surface, readFailure, save: async () => {}, signal }), true);
  assert.equal(turn.desktop_submit_state, 'settled');
  assert.equal(turn.product_failure?.worker?.code, 'EPERM');
});

test('gradeCase independently verifies OPS-C03 deliverables when blocked by route change after engine terminal', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-opsc03-engine-grade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = path.join(root, 'workspace');
  const out = path.join(ws, 'output');
  const turnsDir = path.join(root, 'turns');
  await mkdir(out, { recursive: true });
  await mkdir(turnsDir, { recursive: true });

  const refPath = path.join(root, 'ref.json');
  await writeFile(refPath, JSON.stringify({
    expected: { incident_total_CNY: 813000, complaints_total: 17, contacted: 12, remaining: 5, committed_budget: 86000, budget_remaining: 34000 },
  }));
  const factPath = path.join(out, 'fact_check.json');
  await writeFile(factPath, JSON.stringify({
    incident_total_CNY: 813000, complaints_total: 17, contacted: 12, remaining: 5, committed_budget: 86000, budget_remaining: 34000,
    unresolved_causes: ['渠道 503 原因待查'],
  }));
  const mdPath = path.join(out, '处置复盘.md');
  await writeFile(mdPath, '# 处置复盘\n事故金额 813,000 元，503 待查。\n');

  const receipt = {
    sessionId: 'ses_c03', messageID: 'msg_c03',
    messages: [
      { id: 'msg_c03', role: 'user', sessionId: 'ses_c03', parts: [{ type: 'text', text: '核对事实' }] },
      { id: 'msg_a_c03', role: 'assistant', sessionId: 'ses_c03', parentID: 'msg_c03', finish: 'stop', time: { completed: 2000 }, parts: [] },
    ],
  };
  await writeFile(path.join(turnsDir, '01-engine.json'), JSON.stringify(receipt));
  const snapshotSha = hash(JSON.stringify(receipt));
  const factBuf = await readFile(factPath);
  const mdBuf = await readFile(mdPath);
  const factSha = hash(factBuf);
  const mdSha = hash(mdBuf);

  const job = {
    case_id: 'OPS-C03', folder: root, workspace: ws, output_dir: out, reference_path: refPath,
    prompts: ['核对事实'], inputs: [], expected: { files: ['fact_check.json', '处置复盘.md'] },
  };
  const row = {
    case_id: 'OPS-C03', status: 'blocked', workspaceId: 'ws_c03', workspace: ws, output_dir: out,
    reason: '已离开原测试会话，停止读取本轮桌面正文',
    workspace_network: [{
      request_id: 'req_c03', workspaceId: 'ws_c03', method: 'POST',
      path: '/workspace/ws_c03/mobilecoder/session/ses_c03/prompt_async',
      http_status: 204, started_at: 1010, response_at: 1030, sessionId: 'ses_c03', messageID: 'msg_c03',
    }],
    turns: [{
      index: 1, status: 'blocked', sessionId: 'ses_c03', messageID: 'msg_c03', assistant_message_id: 'msg_a_c03',
      submit_request_id: 'req_c03', submitted_at: 1000, submission_http_status: 204,
      engine_terminal_observed_at: 2100, ended_at: 2100, route_changed_at: 1500,
      engine_receipt: 'turns/01-engine.json', last_snapshot_sha256: snapshotSha,
      engine_output_assistant_id: 'msg_a_c03',
      outputs: [
        { name: 'fact_check.json', bytes: factBuf.length, sha256: factSha },
        { name: '处置复盘.md', bytes: mdBuf.length, sha256: mdSha },
      ],
    }],
  };

  const graded = await gradeCase(job, row);
  assert.equal(graded.business, 'unverified');
  assert.equal(graded.engineBusiness, 'passed');
  assert.equal(graded.engineOutputSource, 'engine-terminal-snapshot');
});
