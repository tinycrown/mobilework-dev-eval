import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { builtinCases } from './builtin-catalog.mjs';
import { runCampaign } from './campaign.mjs';
import { chains, modules } from './chain-contracts.mjs';
import { loadConfig } from './config.mjs';
import { recoverySuite } from './recovery-catalog.mjs';
import { makeValidationPlan } from './validation.mjs';

const split = values => values?.flatMap(value => value.split(',')).map(value => value.trim()) ?? [];

async function readBaseline(input) {
  if (!input) return undefined;
  const target = path.resolve(input);
  const file = (await stat(target)).isDirectory() ? path.join(target, 'run.json') : target;
  const baseline = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!baseline || typeof baseline.runId !== 'string' || !Array.isArray(baseline.cases) || !Array.isArray(baseline.selected)) {
    throw Error('基线不是有效的 run.json');
  }
  return baseline;
}

function listContracts() {
  for (const module of modules) console.log('模块 ' + module.id + '  ' + module.title + '  ' + module.chains.join(', '));
  for (const chain of chains) console.log('链路 ' + chain.id + '@' + chain.version + '  ' + chain.title);
}

try {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, output: { type: 'string' }, case: { type: 'string', multiple: true },
    suite: { type: 'string' }, module: { type: 'string', multiple: true }, chain: { type: 'string', multiple: true },
    all: { type: 'boolean' }, 'local-only': { type: 'boolean' }, compare: { type: 'string' }, strict: { type: 'boolean' },
    'client-root': { type: 'string' }, cdp: { type: 'string' }, list: { type: 'boolean' },
    'max-flow-errors': { type: 'string' },
    'approval-assist': { type: 'boolean' },
    model: { type: 'string' },
    'question-mode': { type: 'string' },
    'question-timeout-seconds': { type: 'string' },
    perf: { type: 'boolean' },
    'worker-perf': { type: 'boolean' },
    'worker-kernel': { type: 'boolean' },
    'perf-interval': { type: 'string' },
    'perf-cooldown': { type: 'string' },
    'clean-workspaces': { type: 'boolean' },
    'keep-workspaces': { type: 'boolean' },
    'clean-workspace-every': { type: 'string' },
    'cleanup-netlog': { type: 'boolean' },
    plan: { type: 'boolean' }, probe: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node src/main.mjs [--module <编号> | --chain <编号> | --all] [--local-only] [--compare <基线目录或 run.json>]');
    console.log('  [--case <编号>] [--suite recovery|local-recovery] [--client-root <工作树>] [--cdp <本机地址>]');
    console.log('  [--config <文件>] [--output <记录目录>] [--strict] [--approval-assist] [--max-flow-errors <正整数>] [--plan | --probe | --list]');
    console.log('  默认以流程执行结果决定退出码，--strict 同时要求业务断言、链路证据和适用的人工复核通过。');
    console.log('  --approval-assist 在完全访问模式下自动审批失败退回手工时按安全条件接管点击一次，保留产品失败证据且严格验收仍不通过。');
    console.log('  --model <菜单完整名称> 普通桌面题指定模型，选择无法核实时不发题。');
    console.log('  --question-mode first|manual 桌面追问默认逐题选择第一项，manual 只记录并等待人工应答。');
    console.log('  --question-timeout-seconds <正整数> 每次追问的独立等待秒数，默认 60 秒。');
    console.log('  --perf 启用独立资源采样（进程树 + CDP Performance.getMetrics），采样失败不影响业务验收。');
    console.log('  桌面首发自动采集。工作区梯度与冷解压独立执行，参见 npm run perf:all 和 docs/发送与解压专项.md。');
    console.log('  --perf-interval <毫秒> 资源采样周期，默认 5000（精细采样可设 1000）。');
    console.log('  --worker-perf 额外记录 Windows 桌面 Coder worker 启动期的线程调度、进程读写和阶段日志。');
    console.log('  --worker-kernel 含 --worker-perf。Windows 桌面题首发前申请 WPR 内核录制，需本机确认。');
    console.log('  --perf-cooldown <秒列表> 批次结束后资源回落观测时间点，如 30,60（不计入业务耗时）。');
    console.log('  --clean-workspaces 启动前清理当前输出目录下已核验的历史测试登记。交互终端默认询问。');
    console.log('  --keep-workspaces 同时禁用启动清理和周期清理。');
    console.log('  --clean-workspace-every <整数> 每完成 N 个桌面用例，在下道桌面题启动前清理本批已结算登记，默认 2，0 仅关闭周期清理。');
    console.log('  --cleanup-netlog 在独立 QA 窗口采集工作区 SSE 连接归还证据，适合短批复测。');
  } else if (values.list) {
    listContracts();
  } else {
    if (values.plan && values.probe) throw Error('--plan 与 --probe 只能选一个');
    if (values['clean-workspaces'] && values['keep-workspaces']) throw Error('--clean-workspaces 与 --keep-workspaces 不能同时使用');
    const overrides = {};
    if (values['clean-workspaces']) overrides.cleanWorkspaces = true;
    if (values['keep-workspaces']) overrides.cleanWorkspaces = false;
    if (values['cleanup-netlog']) overrides.cleanupNetlog = true;
    if (values['clean-workspace-every'] !== undefined) overrides.cleanWorkspaceEvery = Number(values['clean-workspace-every']);
    if (values.model !== undefined) overrides.desktopModel = values.model;
    if (values['question-mode'] !== undefined) overrides.questionMode = values['question-mode'];
    if (values['question-timeout-seconds'] !== undefined) overrides.questionTimeoutSeconds = Number(values['question-timeout-seconds']);
    if (values['approval-assist'] !== undefined) overrides.approvalAssist = values['approval-assist'];
    if (values.perf !== undefined) overrides.perf = values.perf;
    if (values['worker-perf']) overrides.workerPerf = true;
    if (values['worker-kernel']) overrides.workerKernel = true;
    if (values['perf-interval'] !== undefined) {
      overrides.perf = true;
      overrides.perfIntervalMs = Number(values['perf-interval']);
    }
    if (values['perf-cooldown'] !== undefined) {
      overrides.perf = true;
      overrides.perfCooldownSeconds = values['perf-cooldown']
        .split(',')
        .map(v => v.trim())
        .filter(Boolean)
        .map(Number);
    }
    if (values.output) overrides.outputDir = path.resolve(values.output);
    if (values['client-root']) overrides.clientRoot = path.resolve(values['client-root']);
    if (values.cdp) overrides.cdpUrl = values.cdp;

    const requested = [...new Set([...(values.suite ? recoverySuite(values.suite) : []), ...split(values.case)])];
    const moduleIds = split(values.module).map(id => id.toLowerCase());
    const chainIds = split(values.chain).map(id => id.toLowerCase());
    const localOnly = Boolean(values['local-only']);
    const standalone = !values.all && !moduleIds.length && !chainIds.length && (values.case || values.suite);
    if (localOnly && standalone) {
      const local = new Set(builtinCases.filter(c=>c.transport==='local').map(c=>c.case_id));
      const invalid = requested.filter(id=>!local.has(id));
      if (invalid.length) throw Error('--local-only 不能执行非本地或未知用例 '+invalid.join(', '));
    }
    const all = Boolean(values.all || (localOnly && !standalone && !moduleIds.length && !chainIds.length));
    const hasValidation = all || moduleIds.length > 0 || chainIds.length > 0;
    if (values.compare && (values.plan || values.probe)) {
      throw Error('--compare 不能与 --plan 或 --probe 同时使用');
    }
    if (values.probe && hasValidation) throw Error('--probe 仅检查桌面连接，不能同时执行链路选择');

    if (!hasValidation && (values.case || values.suite)) overrides.caseIds = requested;
    const config = await loadConfig(values.config, overrides);
    if (hasValidation) {
      config.validationPlan = makeValidationPlan({
        modules, chains, builtinCases, configured: config.caseIds, requested, moduleIds, chainIds, all, localOnly,
      });
      config.caseIds = config.validationPlan.caseIds;
    }
    const baseline = await readBaseline(values.compare);
    const actor = new AbortController();
    const cancel = () => actor.abort(Error('用户中断测试'));
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const result = await runCampaign(config, { mode: values.plan ? 'plan' : values.probe ? 'probe' : 'run',
        signal: actor.signal, baseline, strict: values.strict,
        maxFlowErrors: values['max-flow-errors'] === undefined ? undefined : Number(values['max-flow-errors']) });
      process.exitCode = result.exitCode;
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
