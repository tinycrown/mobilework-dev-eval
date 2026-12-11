import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCampaign } from '../src/campaign.mjs';
import { createCollector } from '../src/collector.mjs';
import { inventory } from '../src/dev-turn.mjs';
import { summarizeFlowMetrics } from '../src/flow-metrics.mjs';
import { gradeCase } from '../src/grade.mjs';
import { writeReport } from '../src/report.mjs';
import { platformBinary, pythonCandidates, resolveBun } from '../src/runtime-tools.mjs';
import { resolveModelProxy } from '../src/special-model.mjs';
import { atomicWrite, cleanText } from '../src/storage.mjs';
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
