import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { attachmentClaims } from '../src/ops-attachment.mjs';
import {
  isElectronExecutable,
  lookupPosixDesktop,
  parseLinuxProcStat,
  parseLsofListenerPids,
  parsePosixPsRows,
  parseSsListenerPids,
  parseSwitchValue,
} from '../src/platform-process.mjs';
import {
  classifyProcessRole,
  createPerfSampler,
  createWindowsPersistentSampler,
  normalizeCdpMetrics,
  parseLinuxProcStatus,
  parseMacPsTree,
  parsePosixCpuTimeSeconds,
} from '../src/perf-sampler.mjs';
import {
  classifyToolOrigin,
  normalizeUsageRecord,
  summarizeCaseModelEfficiency,
  summarizeRunModelEfficiency,
} from '../src/model-efficiency.mjs';
import { alignResourceSamplesToCases } from '../src/perf-align.mjs';
import {
  appendPerfHistory,
  compareRuns,
  renderPerfAndCompareMarkdown,
} from '../src/perf-compare.mjs';

test('Phase 1: cross-platform Electron executable & CLI switch parsers (incl. unquoted spaces)', () => {
  assert.equal(isElectronExecutable('C:\\repo\\node_modules\\electron\\dist\\electron.exe', 'win32'), true);
  assert.equal(isElectronExecutable('C:\\repo\\node.exe', 'win32'), false);
  assert.equal(isElectronExecutable('/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', 'darwin'), true);
  assert.equal(isElectronExecutable('/Applications/MobileWork.app/Contents/MacOS/MobileWork', 'darwin'), true);
  assert.equal(isElectronExecutable('/repo/node_modules/electron/dist/electron', 'linux'), true);
  assert.equal(isElectronExecutable('/usr/bin/node', 'linux'), false);

  assert.equal(parseSwitchValue('electron --type=renderer --user-data-dir="/tmp/mw dev" --remote-debugging-port=9223', 'type'), 'renderer');
  assert.equal(parseSwitchValue('electron --type=renderer --user-data-dir="/tmp/mw dev" --remote-debugging-port=9223', 'user-data-dir'), '/tmp/mw dev');
  assert.equal(
    parseSwitchValue('/App/Electron --user-data-dir=/Users/qa/Application Support/MobileWork Dev --remote-debugging-port=9223', 'user-data-dir'),
    '/Users/qa/Application Support/MobileWork Dev',
  );
  assert.equal(parseSwitchValue('electron --remote-debugging-port 9223', 'remote-debugging-port'), '9223');

  assert.deepEqual(parseLsofListenerPids('p1234\nf10\np1234\np5678\n'), [1234, 5678]);
  assert.deepEqual(
    parseSsListenerPids('LISTEN 0 128 127.0.0.1:9223 0.0.0.0:* users:(("electron",pid=4321,fd=22))\n', 9223),
    [4321],
  );
  const psRows = parsePosixPsRows(' 100 1 /app/electron --user-data-dir=/u/data\n 101 100 /app/electron --type=renderer --remote-debugging-port=9223\n');
  assert.equal(psRows.length, 2);
  assert.equal(psRows[1].ppid, 100);

  const stat = parseLinuxProcStat('1234 (electron helper) S 100 100 100 0 -1 4194304 1 0 0 0 150 50 0 0 20 0 12 0 987654 0 0');
  assert.equal(stat.ppid, 100);
  assert.equal(stat.utime, 150);
  assert.equal(stat.stime, 50);
  assert.equal(stat.starttime, '987654');
});

test('Phase 1: lookupPosixDesktop verifies macOS spaces, Linux PID reuse & same-second exe replacement', async () => {
  const execMac = async (cmd, args) => {
    if (cmd === 'lsof' && args.includes('-iTCP:9223')) return { stdout: 'p200\n' };
    if (cmd === 'lsof' && args.includes('-d')) return { stdout: 'p200\nn/repo/Electron.app/Contents/MacOS/Electron\n' };
    if (cmd === 'ps' && args.includes('lstart=')) return { stdout: 'Sat Dec 13 10:00:00 2026\n' };
    if (cmd === 'ps' && args.includes('pid=,ppid=,command=')) {
      return {
        stdout: [
          '200 1 /repo/Electron.app/Contents/MacOS/Electron --user-data-dir=/Users/qa/Application Support/mw --remote-debugging-port=9223',
          '201 200 /repo/Electron.app/Contents/MacOS/Electron --type=renderer --remote-debugging-port=9223 --app-path=/repo/apps/desktop/electron',
        ].join('\n'),
      };
    }
    throw Error('unexpected cmd ' + cmd);
  };
  const macInfo = await lookupPosixDesktop('http://127.0.0.1:9223', undefined, { platform: 'darwin', execFn: execMac });
  assert.equal(macInfo.pid, 200);
  assert.deepEqual(macInfo.profiles, ['/Users/qa/Application Support/mw']);

  // Same-second PID reuse on macOS where executable changes to python3 must be rejected!
  let txtCalls = 0;
  const execMacReplaced = async (cmd, args) => {
    if (cmd === 'lsof' && args.includes('-d')) {
      txtCalls += 1;
      return { stdout: txtCalls === 1 ? 'p200\nn/repo/Electron.app/Contents/MacOS/Electron\n' : 'p200\nn/usr/bin/python3\n' };
    }
    return execMac(cmd, args);
  };
  await assert.rejects(
    () => lookupPosixDesktop('http://127.0.0.1:9223', undefined, { platform: 'darwin', execFn: execMacReplaced }),
    /调试进程已更换/,
  );

  let startCall = 0;
  const execLinuxReuse = async (cmd) => {
    if (cmd === 'ss') return { stdout: 'LISTEN 0 128 127.0.0.1:9223 0.0.0.0:* users:(("electron",pid=300,fd=12))\n' };
    if (cmd === 'ps') return { stdout: '300 1 /repo/electron --user-data-dir=/home/qa/mw\n' };
    throw Error('unexpected cmd ' + cmd);
  };
  await assert.rejects(
    () => lookupPosixDesktop('http://127.0.0.1:9223', undefined, {
      platform: 'linux',
      execFn: execLinuxReuse,
      readlinkFn: async () => '/repo/electron',
      readFileFn: async () => {
        startCall += 1;
        return `300 (electron) S 1 1 1 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 ${startCall === 1 ? '11111' : '22222'} 0 0`;
      },
    }),
    /调试进程已更换/,
  );
});

test('Phase 1: config.json uses portable relative clientRoot & validates perf options', async () => {
  const cfg = await loadConfig();
  assert.equal(cfg.perf, false);
  assert.equal(cfg.perfIntervalMs, 5000);
  assert.deepEqual(cfg.perfCooldownSeconds, []);
  assert.ok(path.isAbsolute(cfg.clientRoot));
});

test('Phase 2: Windows persistent sampler handles spawn ENOENT without crashing process', async () => {
  const broken = createWindowsPersistentSampler({ command: 'definitely-nonexistent-pwsh-binary-xyz' });
  await assert.rejects(() => broken.query([process.pid], { timeoutMs: 2000 }), /启动失败/);
  broken.close();
});

test('Phase 2: perf-sampler freezes business window before cooldown & reports per-channel OS/CDP coverage', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw-perf-test-'));
  try {
    assert.equal(classifyProcessRole({ pid: 10, rootPid: 10, name: 'electron.exe', command: '' }), 'electron-main');
    assert.equal(classifyProcessRole({ pid: 11, rootPid: 10, name: 'electron.exe', command: '--type=renderer' }), 'electron-renderer');
    assert.equal(classifyProcessRole({ pid: 12, rootPid: 10, name: 'bun.exe', command: 'openwork-server' }), 'workspace-server');
    assert.equal(classifyProcessRole({ pid: 13, rootPid: 10, name: 'opencode.exe', command: 'opencode serve' }), 'coder-engine');
    assert.equal(classifyProcessRole({ pid: 14, rootPid: 10, name: 'python.exe', command: 'python script.py' }), 'tool-subprocess');

    assert.equal(parsePosixCpuTimeSeconds('01:02.50'), 62.5);
    const macRows = parseMacPsTree(' 10 1 102400 00:05.00 /App/Electron\n');
    assert.equal(macRows[0].residentBytes, 102400 * 1024);
    const linuxStatus = parseLinuxProcStatus('Name:\telectron\nVmRSS:\t204800 kB\nRssAnon:\t102400 kB\n');
    assert.equal(linuxStatus.residentBytes, 204800 * 1024);

    let inCooldownPhase = false;
    const sampler = createPerfSampler({
      runDir: dir,
      enabled: true,
      intervalMs: 5000,
      cooldownSeconds: [0.05],
      platform: 'win32',
      getDesktopRuntime: () => ({ pid: 100, creationId: 'tick-1' }),
      osCollector: async roots => {
        if (roots.includes(500)) {
          return [{ pid: 500, ppid: 1, name: 'node.exe', command: 'order-etl.cjs', creationId: 'iso-1', residentBytes: 50_000_000, privateBytes: 40_000_000, handleCount: 80, cpuSeconds: 0.2 }];
        }
        // Cooldown memory spikes higher than business peak — MUST NOT contaminate overall business peak!
        const mem = inCooldownPhase ? 900_000_000 : 500_000_000;
        return [{ pid: 100, ppid: 1, name: 'electron.exe', command: 'electron', creationId: 'tick-1', residentBytes: mem, privateBytes: mem, handleCount: 400, cpuSeconds: 1.0 }];
      },
      readCdpMetrics: async () => inCooldownPhase ? null : [
        { name: 'JSHeapUsedSize', value: 70_000_000 },
        { name: 'JSHeapTotalSize', value: 90_000_000 },
        { name: 'Nodes', value: 1600 },
        { name: 'JSEventListeners', value: 1100 },
      ],
    });

    await sampler.start();
    sampler.registerIsolatedPid(500, 'bnd-ops-02-etl');
    await sampler.enterCase('OPS-C03', 'running');
    await sampler.leaveCase('OPS-C03');
    sampler.unregisterIsolatedPid(500);
    // Enter cooldown where desktop memory spikes and CDP returns null
    await sampler.runCooldown([0.02]);
    inCooldownPhase = true;
    await sampler.sampleNow('cooldown', { boundary: true, cooldownOffsetSec: 60 });
    const summary = await sampler.finalize();

    assert.equal(summary.overall.desktop.residentBytes.max, 500_000_000); // cooldown 900MB excluded!
    assert.equal(summary.status, 'partial'); // missing CDP in cooldown -> partial, NOT ok!
    assert.ok(summary.channels.os.coverage === 1);
    assert.ok(summary.channels.cdp.coverage < 1);
    assert.ok(summary.overall.isolated.sampleCount >= 1);
    assert.deepEqual(normalizeCdpMetrics([{ name: 'JSHeapUsedSize', value: 123 }]).jsHeapUsedBytes, 123);

    const ndjson = (await readFile(path.join(dir, 'resource-samples.ndjson'), 'utf8')).trim().split('\n');
    assert.equal(ndjson.length, summary.samples);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Phase 2: model-efficiency matches real call_mobilework_result_ finalizer & ops-attachment extracts approx count', () => {
  const opencode = normalizeUsageRecord({ input: 108914, output: 5527, reasoning: 2000, cache: { read: 437632, write: 0 } });
  assert.equal(opencode.totalTokens, 108914 + 437632 + 5527);

  assert.equal(classifyToolOrigin({
    name: 'result_file',
    callId: 'call_mobilework_result_ses_123_msg_456',
    partId: 'prt_mobilework_result_ses_123_msg_456',
  }), 'system_generated');
  assert.equal(classifyToolOrigin({ name: 'read', callId: 'call_adf10ed2' }), 'model_initiated');

  const row = {
    case_id: 'OPS-C03',
    turns: [{
      steps: [{ id: 'msg_1', tokens: { input: 108914, output: 5527, reasoning: 1000, cache: { read: 437632, write: 0 } } }],
      retry_recovery: { first_engine_receipt: { id: 'msg_0', tokens: { input: 1000, output: 100, cache: { read: 0, write: 0 } } } },
      tools: [
        { name: 'excel_write', callId: 'c1', status: 'error', error: 'Invalid input' },
        { name: 'excel_write', callId: 'c2', status: 'error', error: 'Invalid input' },
        { name: 'result_file', callId: 'call_mobilework_result_ses_1_msg_1', partId: 'prt_mobilework_result_ses_1_msg_1', status: 'completed' },
      ],
    }],
  };
  const eff = summarizeCaseModelEfficiency(row);
  assert.equal(eff.tools.modelInitiated, 2);
  assert.equal(eff.tools.systemGenerated, 1);
  assert.equal(eff.tools.consecutiveDuplicateErrors, 1);
  assert.equal(eff.failedRetrySteps, 1);
  assert.equal(summarizeRunModelEfficiency([row]).overall.totalTokens, eff.totalTokens);

  // P1: OPS-C03 approx count extraction
  const claims = attachmentClaims('压力附件共约 2301 条记录，金额合计约 8,251 万元。');
  assert.deepEqual(claims.counts, [2301]);
});

test('Phase 2: perf-align reads real step.time.created/completed & tool.time.start/end and isolates cross-case samples', () => {
  const rows = [
    {
      case_id: 'CASE-A',
      started_at: 1000,
      ended_at: 21000,
      turns: [{
        steps: [{ time: { created: 2000, completed: 18000 } }],
        tools: [{ time: { start: 5000, end: 6500 } }],
      }],
    },
    {
      case_id: 'CASE-B',
      started_at: 22000,
      ended_at: 30000,
      special: {
        toolExecutions: [{ startedAt: new Date(23000).toISOString(), endedAt: new Date(28000).toISOString() }],
      },
    },
  ];
  const samples = [
    { ts: 5500, caseId: 'CASE-A', trigger: 'periodic', desktop: { residentBytes: 120, cpuPercent: 20 } },
    { ts: 10500, caseId: 'CASE-A', trigger: 'periodic', desktop: { residentBytes: 130, cpuPercent: 30 } },
    { ts: 15500, caseId: 'CASE-A', trigger: 'periodic', desktop: { residentBytes: 140, cpuPercent: 40 } },
    // Sample tagged CASE-B inside CASE-A window must NOT leak into CASE-A
    { ts: 12000, caseId: 'CASE-B', trigger: 'periodic', desktop: { residentBytes: 999999, cpuPercent: 99 } },
    { ts: 25000, caseId: 'CASE-B', trigger: 'periodic', isolated: { residentBytes: 500, cpuPercent: 10 } },
  ];
  const aligned = alignResourceSamplesToCases(samples, rows, { intervalMs: 5000 });
  assert.equal(aligned['CASE-A'].stages.model_request.status, 'ok');
  assert.equal(aligned['CASE-A'].stages.model_request.residentPeakBytes, 140); // 999999 from CASE-B excluded!
  assert.equal(aligned['CASE-A'].stages.overlap.sampleCount, 1);
  assert.equal(aligned['CASE-B'].stages.tool_execution.sampleCount, 1);
});

test('Phase 3: compareRuns reads real byChannel.desktop.stages and blocks early-failure false improvements', async () => {
  const baseline = {
    runId: 'run-base',
    ended_at: 1000,
    platform: 'win32-x64',
    target: { rendererBundle: 'compiled' },
    questionMode: 'first',
    selected: ['OPS-C03'],
    product: { version: 'MW-V1.0.1', commit: 'aaa111', engine: '1.0.0' },
    workspaceInventory: { qaCount: 2 },
    counts: { flowCompleted: 1, strictPassed: 1, businessPassed: 1 },
    flowMetrics: {
      byChannel: {
        desktop: {
          stages: {
            submitToAccepted: { p50Ms: 2076, p95Ms: 2076 },
            submitToFirstVisible: { p50Ms: 23788, p95Ms: 23788 },
            submitToEngineTerminal: { p50Ms: 144623, p95Ms: 144623 },
            engineTerminalToDesktopReadback: { p50Ms: 116, p95Ms: 116 },
          },
        },
      },
    },
    performance: {
      status: 'ok',
      platform: 'win32',
      intervalMs: 1000,
      samples: 10,
      validSamples: 10,
      skipped: 0,
      errors: 0,
      coverage: 1,
      overall: {
        desktop: { residentBytes: { max: 2_800_000_000 }, privateBytes: { max: 2_900_000_000 }, handleCount: { max: 3500 }, cpuPercent: { avg: 25 } },
        cdp: { jsHeapUsedBytes: { max: 120_000_000, delta: 60_000_000 }, domNodes: { max: 2000 }, jsEventListeners: { max: 1500 } },
      },
    },
    modelEfficiency: { overall: { uncachedInputTokens: 100000, cacheReadTokens: 400000, outputTokens: 5000, reasoningTokens: 1000, totalTokens: 505000, cacheReadShare: 0.8, cacheReadShareNote: 'note', tools: { modelInitiated: 18, systemGenerated: 1, failed: 3, consecutiveDuplicateErrors: 2 } } },
    cases: [{ case_id: 'OPS-C03', status: 'completed', flowStatus: 'completed', elapsedMs: 147898 }],
  };

  const current = structuredClone(baseline);
  current.runId = 'run-opt';
  current.ended_at = 2000;
  current.product.commit = 'bbb222';
  current.flowMetrics.byChannel.desktop.stages.submitToAccepted.p50Ms = 2964;
  current.flowMetrics.byChannel.desktop.stages.engineTerminalToDesktopReadback.p50Ms = 34;

  const cmp = compareRuns(current, baseline);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.latency.submitToAccepted.p50Ms.before, 2076);
  assert.equal(cmp.latency.submitToAccepted.p50Ms.after, 2964);
  assert.equal(cmp.latency.engineTerminalToDesktopReadback.p50Ms.after, 34);

  const byModel=name=>({turns:[{caseId:'OPS-C03',turn:1,model:{actual:[name]}}]});
  const different=compareRuns({...current,desktopDiagnostics:byModel('glm')},{...baseline,desktopDiagnostics:byModel('deepseek')});
  assert.equal(different.comparable,false);
  assert.equal(different.latency.submitToAccepted.p50Ms.direction,null);
  assert.equal(different.perCaseElapsed[0].delta,null);

  // Early-failed case (100ms) vs completed case (147,898ms) MUST NOT be comparable or "improved 99.93%"
  const failedRun = structuredClone(current);
  failedRun.counts.flowCompleted = 0;
  failedRun.cases[0] = { case_id: 'OPS-C03', status: 'failed', flowStatus: 'failed', elapsedMs: 100 };
  const failCmp = compareRuns(failedRun, baseline);
  assert.equal(failCmp.comparable, false);
  assert.ok(failCmp.perCaseElapsed[0].notComparableReason);
  assert.equal(failCmp.perCaseElapsed[0].direction, null);
  assert.ok(failCmp.latency.submitToAccepted.p50Ms.notComparableReason);

  const md = renderPerfAndCompareMarkdown({ ...current, perfComparison: cmp }).join('\n');
  assert.ok(md.includes('引擎终态至桌面确认 P50 (ms)'));

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mw-history-test-'));
  try {
    const historyFile = await appendPerfHistory(tmpDir, current);
    const saved = JSON.parse((await readFile(historyFile, 'utf8')).trim());
    assert.equal(saved.latencyP50Ms.submitToAccepted, 2964);
    assert.equal(saved.latencyP50Ms.engineTerminalToDesktopReadback, 34);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Real-trace replay: perf-verify-1213-293984 OPS-C03 aligns stages, splits finalizer & compares real latencies', async t => {
  const runDir = path.resolve('runs/perf-verify-1213-293984/desktop/2026-12-13T08-09-25-617Z-TO9mAe');
  const resultPath = path.join(runDir, 'cases/OPS-C03/result.json');
  const runPath = path.join(runDir, 'run.json');
  const samplesPath = path.join(runDir, 'resource-samples.ndjson');
  try {
    await Promise.all([access(resultPath), access(runPath), access(samplesPath)]);
  } catch {
    t.skip('本地不存在 runs/perf-verify-1213-293984 历史实机轨迹');
    return;
  }
  const [resultRow, runJson, rawNdjson] = await Promise.all([
    readFile(resultPath, 'utf8').then(JSON.parse),
    readFile(runPath, 'utf8').then(JSON.parse),
    readFile(samplesPath, 'utf8'),
  ]);
  const samples = rawNdjson.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

  const aligned = alignResourceSamplesToCases(samples, [resultRow], { intervalMs: 1000 });
  const stages = aligned['OPS-C03'].stages;
  assert.ok(stages.model_request.sampleCount > 150, 'real assistant window samples must not fall into unknown');
  assert.ok(stages.overlap.sampleCount >= 1, 'overlapping tool samples must be separated');

  const eff = summarizeCaseModelEfficiency(resultRow);
  assert.equal(eff.totalTokens, 768419);
  assert.equal(eff.tools.modelInitiated, 13);
  assert.equal(eff.tools.systemGenerated, 1);

  const cmp = compareRuns(runJson, runJson);
  assert.equal(cmp.latency.submitToAccepted.p50Ms.after, 2964);
  assert.equal(cmp.latency.submitToFirstVisible.p50Ms.after, 31840);
  assert.equal(cmp.latency.submitToEngineTerminal.p50Ms.after, 201605);
  assert.equal(cmp.latency.engineTerminalToDesktopReadback.p50Ms.after, 34);
});
