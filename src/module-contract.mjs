import { execFile } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { errorDetail, saveJson } from './storage.mjs';

const execute = promisify(execFile);
const evidenceFolder = 'module-contract';
const renderer = 'apps/app';
const server = 'apps/server';
const desktop = 'apps/desktop';
const nodeReporter = new URL('./module-contract-node-reporter.mjs', import.meta.url).href;
const group = (workspace, ...files) => ({ workspace, files });
const file = (location, ...checks) => ({ location, checks });
const check = (id, label, productTestTitle) => ({ id, label, productTestTitle });

export const sessionPromptReceiptChecks = [
  check('SES-OP-STABLE', '真实工作区服务对首次受理和同轮重试返回同一操作 ID', '发送受理编号跟随工作区和消息身份，重连原轮次保留编号'),
  check('SES-OP-SCOPE', '旧提交可正常受理，操作回执仅签发给有效工作区轮次', '未授权、未受理、缺少轮次身份和工作区外的请求不返回受理编号'),
];

const specs = {
  WS: {
    title: '工作区与运行时租约',
    groups: [
      group(renderer, file('src/react-app/shell/workspace-registration-lease.test.ts',
        check('WS-BIND', '目标登记后发布同源的 workspace 资格和端点', '租约已含目标：直接返回端点，且资格表同源发布'),
        check('WS-SWITCH', '等待旧账号的工作区登记时，账号换代阻断执行', '等待中换号：按原身份错误结束，不借新租约继续'))),
      group(server, file('src/workspace-prepare-route.e2e.test.ts',
        check('WS-PREPARE', '当前代次的本地工作区经 HTTP 准备并达到 ready', '本地工作区：对当前代次准备一次，返回 ready 与代次')),
      file('src/registry-epoch-http.test.ts',
        check('WS-STALE', '工作区旧代次的只读请求返回结构化冲突', '工作区 GET 的登记代际：回环缺头 400，跨代 409，同代缺 id 404'))),
    ],
  },
  SES: {
    title: '会话回合与同步收口',
    groups: [
      group(renderer, file('src/react-app/shell/session-route-prompt.test.ts',
        check('SES-REQUEST', '并行准备请求材料，登记稳定消息身份', '并行启动 parts/extraParallel,返回稳定 id 与 recovery 登记'),
        check('SES-SUBMIT', '真实提交状态先于返回，防止活跃轮被配置重载打断', 'promptAsync 等待期间已登记 busy，阻止模型变更 reload 打断刚开始的请求')),
      file('src/react-app/domains/session/sync/turn-completion.test.ts',
        check('SES-COMPLETE', '终轮完成可回灌封盘，审批等待保持合法暂停', 'HITL 等待期的 unfinished/no-output → 合法暂停，不裁决不封盘')),
      file('scripts/session-recovery-control.test.ts',
        check('SES-RESTORE', '恢复推进保持原稳定消息身份', 'marks server progress without changing the stable message identity'))),
      { ...group(server, file('src/server-request-lifecycle.e2e.test.ts', ...sessionPromptReceiptChecks)), namedChecksOnly: true },
    ],
  },
  MODEL: {
    title: '模型选择、上下文与代理',
    groups: [
      group(renderer, file('src/react-app/shell/session-route-prompt.test.ts',
        check('MODEL-KV', '附件材料进入用户段而保持 system 字节连续', 'KV 缓存契约:带不带落盘附件,system 逐字节相等(附件指示在 user parts)'))),
      group(server, file('src/mobilecoder-plugins/system-prompt-merge-core.test.ts',
        check('MODEL-SYSTEM', '上下文段按固定层级组合且层内序稳定', '按 static → dynamic → 未登记 → semi → control 重排，同层保持投递序')),
      file('src/mobilecoder-plugins/context-prompt-core.test.ts',
        check('MODEL-CONTEXT', '已核验原 system 跨压缩和进程重启稳定续接', '五次连续压缩与重启逐请求恢复原 system，来源不需要位于模型可见尾部'))),
      group(desktop, file('electron/mobilework/model-proxy.test.mjs',
        check('MODEL-PROXY', 'Auto 被实际代理重写到预期模型和推理强度', "routes Auto to its target using the target's default effort"),
        check('MODEL-IDENTITY', '代理拒绝畸形或伪造的 Auto 路由内容', 'rejects malformed or forged Auto payloads'))),
    ],
  },
  AGENT: {
    title: 'Agent Loop、工具执行与父子归属',
    groups: [
      group(renderer, file('tests/subagent-aggregate.test.ts',
        check('AGENT-PART', '区分尚未落地的工具占位和真实工具运行状态', '过滤掉 tool.input.started 建立的流式占位 part（v1 part 未落地的孤儿）'),
        check('AGENT-CHILD', '两种子智能体工具入口都能关联到父任务显示', '双名兼容：aggregateSubagents 对两个工具名都生成胶囊条 items'))),
      group(server, file('src/mobilecoder-plugins/builtin-tool-policy-core.test.ts',
        check('AGENT-POLICY', '工具执行入口遵守运行时工具策略', '执行入口拒绝被屏蔽的工具，保留文档、搜索、专家和自动化能力')),
      file('src/mobilecoder-plugins/tool-result-core.test.ts',
        check('AGENT-RESULT', '工具结果回读和摘要沿用同一持久化来源', '搜索投影在固定结果回读路径与摘要子集保持一致，不改持久化来源'))),
    ],
  },
  HITL: {
    title: '人工审批、追问与待办',
    groups: [
      group(renderer, file('src/react-app/shell/hitl-reply.test.ts',
        check('HITL-APPROVE', '许可回复走会话路由，收到回复后关闭原卡', 'permission reply:线上无任何 directory(query 与 header 均无),成功即清卡'),
        check('HITL-REJECT', '追问拒绝走正确接口并关闭原卡', 'question reject:命中 /question/{id}/reject,成功即清卡'),
        check('HITL-FAILURE', '普通回复错误保留待办，供再次操作', 'permission reply:其它错误 → 抛出,不清卡、不提示 stale'))),
      group(server, file('src/pending-hitl-aggregate.test.ts',
        check('HITL-PENDING', '子目录实例的未完成审批和追问能聚合到统一待办', '会话跑在子目录实例上时,聚合后子目录的待应答出现在列表里'),
        check('HITL-UPSTREAM', '上游待办读取局部失败保持显式失败', '任一上游非 2xx → 整体 502,不返回残缺的部分列表'))),
    ],
  },
  FILE: {
    title: '附件路径、产物预览和下载',
    groups: [
      group(server, file('src/artifact-files.e2e.test.ts',
        check('FILE-ARTIFACT', '多格式产物经工作区 HTTP 服务完成解析、保存和下载', 'resolve, read, write, and download markdown/csv/xlsx/pptx/html artifacts'),
        check('FILE-INBOX', '会话 CWD 相对附件路径按所属目录解析', 'session-CWD-relative paths (../.mobilework/inbox/...) resolve against the session dir with containment checks'),
        check('FILE-PREVIEW', '预览内容基址绑定正确会话目录', 'preview-base resolves the containing directory for both workspace kinds'))),
    ],
  },
  MEM: {
    title: '账号记忆和压缩检查点',
    groups: [
      group(renderer, file('scripts/conversation-memory.test.ts',
        check('MEM-PERSIST', '生成成功后才推进账号记忆检查点', 'advances the checkpoint only after successful memory generation')),
      file('scripts/memory-autogen-scheduler.test.ts',
        check('MEM-SCHEDULE', '静默窗口内用户续发会取消自动整理', '静默期内用户继续对话(idle → thinking),排期被取消,不生成'))),
      group(server, file('src/mobilecoder-plugins/mobilework-compaction-checkpoint.test.ts',
        check('MEM-COMPACT', '压缩上下文保留权威检查清单及已完成状态', '有 client 时把权威清单一并放进压缩上下文'))),
    ],
  },
  TELEMETRY: {
    title: '模型、工具和回合证据关联',
    groups: [
      group(desktop, file('electron/mobilework/model-trace-registry.test.mjs',
        check('TELEMETRY-CALL', '模型调用登记使用稳定字段并按发生顺序写入', '按调用顺序追加：多条记录的键与顺序保持写入序（插件游标对齐的前提）'))),
      group(server, file('src/mobilecoder-plugins/mobilework-otel-moma-trace.test.ts',
        check('TELEMETRY-MATCH', '按实际 traceId 与 spanId 对齐引擎和代理，避免误消费内部调用', 'spanContext 精确匹配：标题生成等内部调用插队的 entry 不被误消费（同 key）')),
      file('src/mobilecoder-plugins/mobilework-otel-trace-logs.test.ts',
        check('TELEMETRY-CONTEXT', '模型请求工具和终态日志挂载本轮正确 span', 'api_request / api_error 挂这次模型调用的 llm span，文本日志同样带 id'),
        check('TELEMETRY-CHILD', '子回合归属已存在链路，不重复创建 run span', '子会话（subagent）不单独建 run span，不会再起一条同链路 trace'))),
    ],
  },
};

export const moduleContractCases = Object.entries(specs).map(([id, spec]) => ({
  case_id: 'MOD-' + id + '-CONTRACT',
  title: spec.title + '模块契约',
  source: 'mobilework-contract',
  group: 'mobilework-contract',
  driver: 'scenario',
  transport: 'local',
  module: id,
  input: { steps: '按被测工作树执行实际产品回归文件，逐项核对独立具名测试结果。' },
  expected: { business: spec.groups.some(item => item.namedChecksOnly)
    ? '所选产品回归及必测检查点全部执行并通过。' : '所有测试文件完整执行，产品回归和必测检查点均通过。',
    oracle: { module: id, checks: spec.groups.flatMap(g => g.files.flatMap(f => f.checks.map(c => c.id))) } },
  benchmark: { timeout_s: 150 },
}));

function normalizedFile(fileName) {
  return fileName.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
}

export function readProductTests(output) {
  const files = new Map();
  let fileName;
  for (const line of output.split(/\r?\n/)) {
    if (/^\d+ tests? failed:$/.test(line)) break;
    const header = /^((?:[^:\r\n]+:)?[^:\r\n]+\.test\.(?:[cm]?[jt]sx?)):$/.exec(line);
    if (header) {
      fileName = normalizedFile(header[1]);
      if (!files.has(fileName)) files.set(fileName, []);
      continue;
    }
    const result = /^\((pass|fail|skip|todo)\)\s+(.+)$/.exec(line);
    if (fileName && result) {
      const name = result[2].replace(/\s+\[[0-9.,]+m?s\]$/, '');
      files.get(fileName).push({ name, status: result[1] });
    }
  }
  const count = kind => Number(output.match(new RegExp('^\\s*(\\d+) ' + kind + '\\s*$', 'm'))?.[1] ?? NaN);
  return { files, passed: count('pass'), failed: count('fail'),
    skipped: count('skip'), todo: count('todo'), fileCount: Number(output.match(/Ran \d+ tests? across (\d+) files?\./)?.[1] ?? NaN) };
}

function readNodeTests(output) {
  const files = new Map();
  const summaries = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (item.kind === 'summary') summaries.push(item.counts);
    if (item.kind === 'test' && typeof item.file === 'string' && typeof item.name === 'string') {
      const fileName = normalizedFile(item.file);
      if (!files.has(fileName)) files.set(fileName, []);
      files.get(fileName).push({ name: item.name, status: item.status });
    }
  }
  const counts = summaries.length === 1 ? summaries[0] ?? {} : {};
  return { files, passed: counts.passed ?? NaN, failed: counts.failed ?? NaN,
    skipped: counts.skipped, todo: counts.todo, cancelled: counts.cancelled, fileCount: files.size };
}

export function evaluateContractGroup(receipt, groupSpec) {
  const results = receipt.runtime === 'node' ? readNodeTests(receipt.stdout) : readProductTests(receipt.stderr + '\n' + receipt.stdout);
  const expected = new Map(groupSpec.files.map(entry => [normalizedFile(entry.location), entry]));
  const entriesFor = location => [...results.files].filter(([name]) => name === location || name.endsWith('/' + location));
  const all = [];
  for (const [location, spec] of expected) {
    const matchingFiles = entriesFor(location);
    for (const required of spec.checks) {
      const entries = matchingFiles.length === 1 ? matchingFiles[0][1].filter(test =>
        test.name === required.productTestTitle || test.name.endsWith(' > ' + required.productTestTitle)) : [];
      const status = entries.length === 1 && entries[0].status === 'pass' ? 'passed'
        : entries.length === 1 && entries[0].status === 'fail' ? 'failed' : 'unverified';
      all.push({ id: required.id, label: required.label, status,
        detail: entries.length === 1 ? entries[0].name
          : '未取得唯一同文件具名断言：' + spec.location + ' / ' + required.productTestTitle });
    }
  }
  const witnessed = [...results.files.values()].flat();
  const uniqueFiles = [...expected.keys()].every(location => entriesFor(location).length === 1 && entriesFor(location)[0][1].length > 0);
  const hasActualFailure = witnessed.some(test => test.status === 'fail');
  const complete = receipt.exitCode === 0 && uniqueFiles && results.fileCount === expected.size &&
    results.files.size === expected.size && results.passed > 0 && results.failed === 0 &&
    !(results.skipped > 0) && !(results.todo > 0) && !(results.cancelled > 0) &&
    witnessed.length === results.passed && witnessed.every(test => test.status === 'pass') &&
    (!groupSpec.namedChecksOnly || (witnessed.length === all.length && all.every(test => test.status === 'passed')));
  const countLabel = Number.isFinite(results.passed) && Number.isFinite(results.failed)
    ? results.passed + ' 通过，' + results.failed + ' 失败' : '未取得完整执行汇总';
  const regressionLabel = groupSpec.namedChecksOnly ? ' 的指定产品回归完整执行' : ' 的产品回归文件完整执行';
  all.push({ id: groupSpec.workspace + '/regressions', label: groupSpec.workspace + regressionLabel,
    status: complete ? 'passed' : hasActualFailure ? 'failed' : 'unverified', detail: countLabel });
  return { checks: all, passed: results.passed, failed: results.failed, discoveredFiles: results.fileCount };
}

async function runProductGroup(groupSpec, bun, root, signal) {
  signal?.throwIfAborted();
  const files = groupSpec.files.map(item => item.location);
  const cwd = path.join(root, groupSpec.workspace);
  const runtime = groupSpec.workspace === desktop ? 'node' : 'bun';
  const binary = runtime === 'node' ? process.execPath : bun;
  const options = groupSpec.workspace === renderer ? ['--isolate', '--conditions=development'] : [];
  if (groupSpec.namedChecksOnly) {
    const titles = groupSpec.files.flatMap(({checks}) => checks.map(test =>
      test.productTestTitle.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')));
    options.push('--test-name-pattern', '^(?:' + titles.join('|') + ')$');
  }
  const args = runtime === 'node' ? ['--test', '--test-reporter', nodeReporter, ...files] : ['test', ...options, ...files];
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.NODE_TEST_CONTEXT;
  const startedAt = Date.now();
  const missing = await Promise.all(files.map(async item => {
    const info = await stat(path.join(cwd, item)).catch(() => null);
    return info?.isFile() ? null : item;
  }));
  const missingFiles = missing.filter(Boolean);
  if (missingFiles.length) return { runtime, binary, cwd, args, startedAt, endedAt: Date.now(), exitCode: null, stdout: '', stderr: '', missingFiles };
  try {
    const result = await execute(binary, args, { cwd, signal, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env });
    return { runtime, binary, cwd, args, startedAt, endedAt: Date.now(), exitCode: 0, ...result };
  } catch (error) {
    return { runtime, binary, cwd, args, startedAt, endedAt: Date.now(), exitCode: Number.isInteger(error.code) ? error.code : null,
      stderr: error.stderr ?? '', stdout: error.stdout ?? '', error: errorDetail(error) };
  }
}

export async function runModuleContract(job, row, { config, signal, save }) {
  const id = job.case_id.match(/^MOD-([A-Z]+)-CONTRACT$/)?.[1];
  const spec = Object.hasOwn(specs, id) ? specs[id] : null;
  if (!spec) throw Error('未知模块契约 ' + job.case_id);
  const output = path.join(job.folder, evidenceFolder);
  const checkout = config.clientRoot;
  const bun = config.bunPath ?? path.join(checkout, 'apps/desktop/resources/sidecars', process.platform === 'win32' ? 'bun.exe' : 'bun');
  const special = row.special = {
    scope: '被测工作树实际产品回归，覆盖渲染层组件、回环 Workspace Server 或代理组件。生产网关、原生 UI 和真实任务由专项链路单独验收。',
    caseExecutionId: job.run_id, checks: [], artifacts: [], missing: [],
  };
  await mkdir(output, { recursive: true });
  try {
    for (const groupSpec of spec.groups) {
      const result = await runProductGroup(groupSpec, bun, checkout, signal);
      const name = groupSpec.workspace.split('/').at(-1) + '-process.json';
      await saveJson(path.join(output, name), { caseId: job.case_id, caseExecutionId: job.run_id, group: groupSpec, ...result });
      special.artifacts.push(evidenceFolder + '/' + name);
      const score = evaluateContractGroup(result, groupSpec);
      special.checks.push(...score.checks.map(entry => entry.id.endsWith('/regressions')
        ? { ...entry, detail: entry.detail + '，耗时 ' + (result.endedAt - result.startedAt) + ' ms' } : entry));
      if (result.missingFiles) special.missing.push(...result.missingFiles.map(name => '被测工作树缺少产品回归 ' + name));
      else if (result.exitCode == null && result.error?.message) special.missing.push(result.error.message);
      await save();
      signal?.throwIfAborted();
    }
    if (special.checks.every(entry => entry.status === 'unverified')) {
      throw Object.assign(Error('未采到可核验的产品回归断言，详见进程收据'), { blocked: true });
    }
  } finally {
    await save();
  }
}
