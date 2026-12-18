import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cleanText, saveJson } from './storage.mjs';
import { resolveBun } from './runtime-tools.mjs';

const execute = promisify(execFile);
const fixtures = fileURLToPath(new URL('recovery-local-fixtures/', import.meta.url));
const evidenceDir = 'recovery-local';

const stopAssertions = new Map([
  ['SES-STOP-01', '停止并进入空闲后，旧 delta 不改写已停止的正文'],
  ['SES-STOP-02', '新轮活动中，两次旧 delta 不改写已停止的正文'],
  ['SES-STOP-03', '新轮完成后，旧 delta 不改写已停止的正文'],
  ['SES-STOP-04', '新轮活动中，旧 part 全量更新不改写已停止的正文'],
  ['SES-STOP-05', '新轮活动中，旧完成帧不修改本轮归属或终态'],
  ['SES-STOP-06', '不同工作区的相同会话 ID 不串轮、不串正文'],
  ['SES-STOP-07', '正常新轮正文、回合代次和终态正确'],
]);

const memoryAssertions = new Map([
  ['MEM-REC-01-write-and-checkpoint', '记忆写回有新版本、内容正确、checkpoint 前移及临时会话清理'],
  ['MEM-REC-02-first-request-readback', '新会话首个 system 读到并带入已保存的当前账号记忆版本'],
  ['MEM-REC-03-generation-switch', '关闭生成保留旧文档，正常发送无生成写回'],
  ['MEM-REC-04-account-switch-and-reset', '切换 A/B 账号和删除保持记忆隔离'],
  ['MEM-REC-05-stale-curation-after-account-switch', '切换账号后拒绝旧整理任务的迟到写回'],
]);

const blocked = message => Object.assign(Error(message), { blocked: true });

function findCases(receipt, assertions, choose) {
  const entries = receipt.cases ?? receipt.results;
  const cases = Array.isArray(entries) ? entries : [];
  return [...assertions].filter(([id]) => choose(id)).map(([id, label]) => {
    const found = cases.filter(row => row.id === id);
    if (found.length !== 1) return { label, status: 'unverified', detail: id + ' 收据缺失或重复' };
    return { label, row: found[0] };
  });
}

export function scoreStopReceipt(receipt, runId) {
  if (receipt.runId !== runId) return [{ label: '回放收据与本次用例一致', status: 'unverified', detail: '用例执行编号不匹配' }];
  return findCases(receipt, stopAssertions, () => true).map(({ label, row, ...check }) => {
    if (!row) return { label, ...check };
    const expected = ['stoppedTextFrozen', 'nextTextPreserved', 'generationPreserved', 'phaseAndOutcomePreserved'];
    if (row.id === 'SES-STOP-06') expected.push('workspaceBUnchanged');
    if (['SES-STOP-02', 'SES-STOP-04', 'SES-STOP-05', 'SES-STOP-06', 'SES-STOP-07'].includes(row.id)) expected.push('nextRunCompletes');
    if (!['passed', 'failed'].includes(row.status) || expected.some(key => typeof row.checks?.[key] !== 'boolean')) {
      return { label, status: 'unverified', detail: row.error ?? '回放缺少断言结果' };
    }
    const failed = expected.filter(key => row.checks[key] === false);
    const details = {
      stoppedTextFrozen: '旧轮正文被改写',
      nextTextPreserved: '新轮正文被改写',
      generationPreserved: '运行代次改变',
      phaseAndOutcomePreserved: '运行阶段或终态改变',
      workspaceBUnchanged: '工作区 B 的正文或运行状态改变',
      nextRunCompletes: '新轮未正确完成和结算',
    };
    return { label, status: failed.length ? 'failed' : 'passed',
      ...(failed.length ? { detail: failed.map(key => details[key]).join('，') } : {}) };
  });
}

export function scoreMemoryReceipt(receipt, firstRequest) {
  const choose = id => id === 'MEM-REC-01-write-and-checkpoint'
    || (firstRequest ? id === 'MEM-REC-02-first-request-readback' : id !== 'MEM-REC-02-first-request-readback');
  if (receipt.acceptanceRequired !== firstRequest) {
    return [{ label: '记忆收据与本次验收范围一致', status: 'unverified', detail: '收据的严格注入模式不匹配' }];
  }
  return findCases(receipt, memoryAssertions, choose).map(({ label, row, ...check }) => {
    if (!row) return { label, ...check };
    if (!['passed', 'failed'].includes(row.result)) return { label, status: 'unverified', detail: '记忆用例缺少验收终态' };
    if (row.result === 'failed') return { label, status: 'failed', detail: row.error ?? '记忆断言失败' };
    if (row.id !== 'MEM-REC-02-first-request-readback') return { label, status: 'passed' };
    const observation = row.observations;
    if (observation?.requestCount !== 1 || observation.positiveControl !== true ||
        !Array.isArray(observation.memoryReads) || !Array.isArray(observation.presentMarkers)) {
      return { label, status: 'unverified', detail: '未捕获唯一首发 SDK 请求及正对照' };
    }
    const passed = observation.observedReadAndInjection === true && row.injectionAcceptance === 'passed';
    return {
      label, status: passed ? 'passed' : 'failed',
      detail: passed ? '唯一首发请求的记忆版本、账号和标记一致' :
        '首发请求已捕获，记忆读取 ' + observation.memoryReads.length + ' 次，system 标记数量 ' + observation.presentMarkers.length,
    };
  });
}

export function scoreSseProcess(processResult, label, expectedFiles) {
  const output = processResult.stdout + '\n' + processResult.stderr;
  const passed = output.match(/^\s*(\d+) pass\s*$/m);
  const failed = output.match(/^\s*(\d+) fail\s*$/m);
  const files = output.match(/Ran \d+ tests? across (\d+) files?\./);
  const skipped = output.match(/^\s*(\d+) skip(?:ped)?\s*$/m);
  if (!passed || !failed || Number(files?.[1]) !== expectedFiles || processResult.exitCode == null) {
    return { label, status: 'unverified', detail: '未采到完整的 Bun 测试文件数及汇总' };
  }
  if (Number(failed[1]) > 0) {
    return { label, status: 'failed', detail: passed[1] + ' 通过，' + failed[1] + ' 失败，详见进程收据' };
  }
  if (Number(passed[1]) === 0 || Number(skipped?.[1] ?? 0) > 0 || processResult.exitCode !== 0) {
    return { label, status: 'unverified', detail: '缺少有效的通过结果，存在跳过或进程异常' };
  }
  return { label, status: 'passed', detail: passed[1] + ' 项通过，覆盖 ' + files[1] + ' 个测试文件' };
}

// Bun 1.3.14 can leave "$lastStatus" unexpanded next to the full-width comma.
// In that case only the whole parameter matrix can prove coverage. Never pick
// one of the two indistinguishable EOF rows or infer the outcome from its order.
export function scoreReconnectMatrix(run, source) {
  const matrix = /test\.each\(\s*\[([\s\S]*?)\]\s*\)\(\s*["']\$mode 后恢复服务端的最后一步 \$lastStatus，补齐正文及审批["']/g;
  const groups = [...source.matchAll(matrix)];
  if (groups.length !== 1) return;
  const shape = groups[0][1].replace(/[\s'"]/g,'').replace(/,$/,'');
  if (shape !== '{mode:eof,lastStatus:completed},{mode:socket-reset,lastStatus:completed},{mode:eof,lastStatus:pending}') return;
  const files = run.stderr.split(/\r?\n(?=[^\r\n]+\.test\.ts:\s*(?:\r?\n|$))/);
  const sections = files.filter(x=>/^(?:.*[\\/])?session-sync-http-reconnect\.test\.ts:\s*$/m.test(x));
  if (sections.length !== 1) return;
  const lines = sections[0].split(/\r?\n/).filter(line=>/^\(\w+\) (?:eof|socket-reset) 后恢复服务端的最后一步 /.test(line));
  const entries = lines.map(line=>line.match(/^\((pass|fail)\) (eof|socket-reset) 后恢复服务端的最后一步 \$lastStatus(?:，|\uFFFD)补齐正文及审批(?: \[[^\]]+\])?\s*$/));
  if (entries.length !== 3 || entries.some(m=>!m) || entries.filter(m=>m[2]==='eof').length!==2) return;
  const allPassed = scoreSseProcess(run,'',2).status==='passed' && entries.every(m=>m[1]==='pass');
  return mode => ({
    status: allPassed ? 'passed' : entries.some(m=>m[2]===mode && m[1]==='fail') ? 'failed' : 'unverified',
    detail: 'Bun 未展开 lastStatus，按源文件参数表及同文件全组结果核验（EOF 两项、TCP reset 一项），不按顺序推断单项',
  });
}

export function scoreSseNamedCases(processResult, scenarios, source = '') {
  const output = processResult.stdout + "\n" + processResult.stderr;
  const lines = output.split(/\r?\n/).filter(line => /^\((pass|fail)\)\s/.test(line));
  const matrix = source && scoreReconnectMatrix(processResult, source);
  return scenarios.map(([label, titleOrAliases]) => {
    const titles = Array.isArray(titleOrAliases) ? titleOrAliases : [titleOrAliases];
    const matches = lines.filter(line => titles.some(title => line.replace(/(completed|pending)\s+，/g,'$1，').includes(title)));
    const mode = titles[0].match(/^(eof|socket-reset) 后恢复服务端的最后一步 completed，/)?.[1];
    if (mode && !matches.length && matrix) return {label,...matrix(mode)};
    if (matches.length !== 1) {
      return { label, status: 'unverified', detail: '未采到唯一的具名 Bun 测试结果' };
    }
    return { label, status: matches[0].startsWith('(pass)') ? 'passed' : 'failed' };
  });
}
async function runBun(bun, args, cwd, signal, destination) {
  signal?.throwIfAborted();
  const startedAt = new Date().toISOString();
  let run;
  try {
    const { stdout, stderr } = await execute(bun, args, {
      cwd, signal, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: { ...process.env, NO_COLOR: '1' },
    });
    run = { exitCode: 0, stdout, stderr };
  } catch (error) {
    run = {
      exitCode: Number.isInteger(error.code) ? error.code : null,
      error: cleanText(String(error.message).split(/\r?\n/)[0]),
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
    };
  }
  await saveJson(destination, { ...run, startedAt, endedAt: new Date().toISOString(), command: [bun, ...args], cwd });
  signal?.throwIfAborted();
  return run;
}

async function readReceipt(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw blocked('本地驱动未生成有效收据 ' + path.basename(file));
  }
}

async function runFixture({ filename, args, receipt, job, config, signal, special, out }) {
  const bun = resolveBun(config);
  const processFile = path.join(out, 'process.json');
  const relativeProcess = path.relative(job.folder, processFile);
  special.artifacts.push(relativeProcess);
  const run = await runBun(bun, [path.join(fixtures, filename), ...args], out, signal, processFile);
  const resultFile = path.join(out, receipt);
  let evidence;
  try { evidence = await readReceipt(resultFile); }
  catch (error) {
    if (run.error) error.message += '，详见 ' + relativeProcess;
    throw error;
  }
  special.artifacts.push(path.relative(job.folder, resultFile));
  return { evidence, run };
}

async function runSse(config, job, out, signal, special) {
  const bun = resolveBun(config);
  for (const suite of [
    {
      name: 'renderer', label: '渲染层回环 HTTP 和重连对账回归测试',
      workspace: 'apps/app', options: ['--isolate', '--conditions=development'],
      files: ['scripts/session-sync-http-reconnect.test.ts', 'scripts/session-sync-orchestration.test.ts'],
      scenarios: [
        ['正常 EOF 后重连并从快照补齐正文和审批', [
          'eof 后恢复服务端的最后一步 completed，补齐正文及审批',
          'eof 后快照补齐正文及丢失审批，批准事件可继续处理',
        ]],
        ['TCP reset 后重连并从快照补齐正文和审批', [
          'socket-reset 后恢复服务端的最后一步 completed，补齐正文及审批',
          'socket-reset 后快照补齐正文及丢失审批，批准事件可继续处理',
        ]],
        ['断流遗漏完成帧和 idle 时对账补齐终态，且只结算一次', '断流窗口同时丢掉完成帧与 idle：对账读到 idle + 终局 → run 自动结算（只结算一次）'],
        ['对账先提交旧合帧，迟到帧不重复追加', '断流重连先提交旧合帧，再由快照补齐；迟到帧不会重复追加'],
      ],
    },
    {
      name: 'service', label: '工作区事件代理及登记代际 HTTP 回归测试',
      workspace: 'apps/server', options: [],
      files: ['src/workspace-event-stream-proxy.e2e.test.ts', 'src/registry-epoch-http.test.ts'],
      scenarios: [
        ['上游中断后保留已收到事件，下游流正常终止', '上游中途断开：已收事件保留，下游流终止不悬挂'],
        ['下游断开后，两种工作区链路取消对应上游流', '下游断开：local 与 remote 链都取消对应的上游事件流'],
        ['工作区读使用旧代次时返回 409', '工作区 GET 的登记代际：回环缺头 400，跨代 409，同代缺 id 404'],
      ],
    },
  ]) {
    const file = path.join(out, suite.name + '-process.json');
    special.artifacts.push(path.relative(job.folder, file));
    const run = await runBun(bun, ['test', ...suite.options, ...suite.files],
      path.join(config.clientRoot, suite.workspace), signal, file);
    const source = suite.name === 'renderer' && run.stderr.includes('$lastStatus')
      ? await readFile(path.join(config.clientRoot,suite.workspace,suite.files[0]),'utf8').catch(()=> '') : '';
    special.checks.push(scoreSseProcess(run, suite.label, suite.files.length), ...scoreSseNamedCases(run, suite.scenarios, source));
  }
}

export async function runRecoveryLocal(job, row, { config, signal, save }) {
  const id = job.case_id;
  const scope = {
    'SES-STOP-MATRIX': '实际渲染层事件入口、状态机及缓存，合成事件按回合阶段重放',
    'SES-LEASE-RESTART': '独立内嵌工作区服务、真实 HTTP 客户端和回环引擎快照夹具',
    'SES-SSE-LOCAL': '回环 HTTP 和 SSE，工作区事件代理、SDK 及渲染层快照对账',
    'MEM-FIRST-REQUEST': '隔离账号存储、实际渲染层首投逻辑及 SDK 边界捕获',
    'MEM-ACCOUNT-ISOLATION': '隔离账号存储、真实账号代次守卫及确定性 SDK 响应',
  }[id];
  if (!scope) throw Error('未注册本地恢复用例 ' + id);
  const special = row.special = { scope, caseExecutionId: job.run_id, checks: [], artifacts: [], missing: [] };
  const out = path.join(job.folder, evidenceDir);
  await mkdir(out, { recursive: true });
  try {
    if (id === 'SES-SSE-LOCAL') {
      await runSse(config, job, out, signal, special);
    } else if (id === 'SES-STOP-MATRIX') {
      const { evidence } = await runFixture({
        filename: 'render-stop-matrix.mjs', args: [config.clientRoot, out, job.run_id],
        receipt: 'result.json', job, config, signal, special, out,
      });
      special.checks.push(...scoreStopReceipt(evidence, job.run_id));
    } else if (id === 'SES-LEASE-RESTART') {
      const { evidence, run } = await runFixture({
        filename: 'snapshot-lease.mjs', args: [config.clientRoot, out],
        receipt: 'receipt.json', job, config, signal, special, out,
      });
      if (evidence.status === 'blocked') {
        throw blocked('内嵌工作区服务前置条件未达到：' + (evidence.error ?? evidence.phase));
      }
      const passed = evidence.status === 'passed' && run.exitCode === 0;
      special.checks.push({
        label: '服务重启后旧租约返回结构化 409，重建后用新租约读到同一会话快照且未重复写入',
        status: passed ? 'passed' : 'failed',
        detail: passed ? '旧请求未到达上游，409 新代次与工作区列表一致，助手 ID 和正文不变' :
          '失败阶段 ' + evidence.phase + '：' + evidence.error,
      });
    } else {
      const firstRequest = id === 'MEM-FIRST-REQUEST';
      const { evidence } = await runFixture({
        filename: 'memory-recovery.mjs', args: [config.clientRoot, out, firstRequest ? 'first-request' : 'account-isolation'],
        receipt: 'receipt.json', job, config, signal, special, out,
      });
      special.checks.push(...scoreMemoryReceipt(evidence, firstRequest));
    }
    if (special.checks.every(check => check.status === 'unverified')) {
      throw blocked('本地恢复驱动缺少可核验的回放结果');
    }
  } finally {
    await save();
  }
}
