import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { sha256File } from './hash.mjs';
import { approvalFixtureName, validateApprovalFixture } from './approval-fixture.mjs';
import { hasSpecialDriver } from './special-cases.mjs';
import { recoveryCases, recoveryCaseIds } from './recovery-catalog.mjs';
import { builtinCases, builtinCaseIds } from './builtin-catalog.mjs';
import { isLegacyWrite02, needsProtocolRoot, protocolAction, write02Prompt } from './protocol-prompts.mjs';

export { gradeCase } from './grade.mjs';

const scenarios = {
  'INT-02': 'permission', 'INT-03': 'permission-deny', 'INT-04': 'workspace-switch-mid-turn'
};
const conversation = new Set(['SES-01', 'SES-02', 'FIL-01', 'FIL-02', 'FIL-03', 'FIL-21', 'OPS-C09', 'OPS-C03', 'OPS-C20']);
const fileTasks = new Set(['FIL-01', 'FIL-02', 'FIL-03', 'FIL-21']);
const exec = promisify(execFile);

// Resolve both the lexical path and any symlinks before copying a dataset input.
async function sourceFile(root, relative, datasetRoot) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) {
    throw new Error('无效的素材相对路径 ' + relative);
  }
  const actual = await realpath(path.resolve(root, relative));
  const rel = path.relative(datasetRoot, actual);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('素材越过数据集根目录 ' + relative);
  return actual;
}

function promptsFor(c, job, config = {}) {
  const prompts = [...(c.input?.prompts ?? (c.input?.prompt ? [c.input.prompt] : []))];
  if (isLegacyWrite02(c,prompts)) {
    prompts[0]=write02Prompt;
    job.prompt_adjustment='WB-WRITE-02 补齐覆盖文件名、新回执内容与读回步骤';
  }
  if (prompts.length===1 && typeof prompts[0]==='string') {
    const action=protocolAction(c,prompts[0]);
    if(action!==prompts[0]){
      prompts[0]=action;
      job.prompt_adjustment='明确协议工具与操作参数';
    }
    if(c.case_id==='OPS-C13' && c.expected?.files?.includes('slides.pptx') && prompts[0].includes('部门OKR汇报slides.pptx')){
      prompts[0]=prompts[0].replace('部门OKR汇报slides.pptx','部门OKR汇报，文件名严格为「slides.pptx」');
      job.prompt_adjustment='明确幻灯片文件名';
    }
  }
  if (needsProtocolRoot(c,prompts[0])) {
    prompts[0]+='\n本题所有相对文件路径均以工作区根目录「{{CASE}}」为基准。请在该目录下使用对应的绝对路径读写文件。';
    job.prompt_adjustment=[job.prompt_adjustment,'明确协议题文件基准目录'].filter(Boolean).join('，');
  }
  if (c.case_id === 'SES-02') prompts.unshift('测试柜编号为 BOX-281，请回复收到。');
  // The scorer requires the exact Markdown filename but the original prompt
  // only names the JSON. State the delivery contract without exposing the oracle.
  if (c.case_id === 'OPS-C03' && c.source==='mobilework-v1.1' && c.driver==='conversation' &&
      prompts.length===1 && typeof prompts[0]==='string' && !prompts[0].includes('处置复盘.md') &&
      job.expected.files?.includes('处置复盘.md')) {
    prompts[0]+='\n请将处置复盘以 Markdown 格式保存到输出目录，文件名为「处置复盘.md」。';
    job.prompt_adjustment='OPS-C03 指定处置复盘.md';
  }
  const webBaseUrl = config.webBaseUrl || process.env.MW_EVAL_WEB_BASE_URL || null;
  return prompts.map(prompt => {
    const text = c.input.variant_prompt ? c.input.variant_prompt + '\n' + prompt : prompt;
    let resolved = text
      .replaceAll('{{INPUT_DIR}}', () => job.input_dir)
      .replaceAll('{{OUTPUT_DIR}}', () => job.output_dir)
      .replaceAll('{{CASE}}', () => job.workspace);
    if (webBaseUrl) resolved = resolved.replaceAll('{{WEB_BASE_URL}}', () => String(webBaseUrl).replace(/\/+$/, ''));
    return resolved;
  });
}

export async function prepareCases(config, runDir) {
  const builtinOnly = config.caseIds?.length > 0 && config.caseIds.every(id => builtinCaseIds.has(id));
  const root = builtinOnly ? null : await realpath(config.datasetRoot);
  const catalogBytes = root ? await readFile(path.join(root, 'catalog.jsonl')) : null;
  const raw = catalogBytes?.toString('utf8').replace(/^\uFEFF/, '') ?? '';
  const cases = raw.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  const byId = new Map(cases.map(c => [c.case_id, c]));
  if (byId.size !== cases.length) throw new Error('数据集中 case_id 重复');
  const ids = config.caseIds ?? cases.filter(c => c.group === 'mobilework-basic-15').map(c => c.case_id);
  for (const item of builtinCases) {
    if (byId.has(item.case_id)) throw new Error('数据集与项目内置用例的 ID 冲突 ' + item.case_id);
    byId.set(item.case_id, item);
  }
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw new Error('caseIds 须为非空、无重复的用例清单');
  for (const id of ids) {
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || !byId.has(id)) throw new Error('未知或无效的用例 ID '+id);
  }
  const catalogHash = catalogBytes ? createHash('sha256').update(catalogBytes).digest('hex') : null;
  const recoveryCatalogHash = createHash('sha256').update(JSON.stringify(recoveryCases)).digest('hex');
  const builtinCatalogHash = createHash('sha256').update(JSON.stringify(builtinCases)).digest('hex');
  let pythonPath = config.pythonPath;
  if (!pythonPath && config.clientRoot && process.platform === 'win32') {
    const sidecar = path.join(config.clientRoot,'apps/desktop/resources/sidecars/python/python.exe');
    if ((await stat(sidecar).catch(()=>null))?.isFile()) pythonPath = sidecar;
  }
  const jobs = [];
  for (const id of ids) {
    const c = byId.get(id);
    const folder = path.resolve(runDir, 'cases', id);
    const workspace = path.join(folder, 'workspace');
    const job = {
      case_id:id, title:c.title, run_id:randomUUID(), folder, workspace,
      peerWorkspace:['INT-04','WS-ABA-LIVE'].includes(id) ? path.join(folder,'workspace-B') : null,
      input_dir:path.join(workspace,'inputs'), output_dir:path.join(workspace,'output'),
      result_path:path.join(folder,'result.json'), scenario_id:scenarios[id] ?? null,
      permission_mode:['INT-02','INT-03'].includes(id) ? 'default' : 'full',
      timeout_s:config.caseTimeoutSeconds ?? c.benchmark?.timeout_s,
      inputs:[], attachments:[], expected:c.expected ?? {}, trace:c.trace ?? {},
      catalog_sha256:catalogHash, pythonPath:pythonPath ?? null,
    };
    const internal = builtinCaseIds.has(id);
    const workbuddy = c.source === 'workbuddy-official' && c.driver === 'workbuddy';
    const adapter = workbuddy && path.join(root, 'workbuddy', 'adapter.py');
    const hasAdapter = adapter && (await stat(adapter).catch(() => null))?.isFile();
    if (internal) {
      job.builtin_catalog_sha256 = builtinCatalogHash;
      job.transport = c.transport;
      if (recoveryCaseIds.includes(id)) job.recovery_catalog_sha256 = recoveryCatalogHash;
    }

    const genericConversation = !workbuddy && !conversation.has(id) && !scenarios[id] && !hasSpecialDriver(id) && (
      (c.driver === 'conversation' && ['mobilework-v1.1', 'mobilework-pilot'].includes(c.source)) ||
      (c.driver === 'protocol' && c.source === 'mobilework-workbuddy-derived')
    );
    if (hasSpecialDriver(id)) {
      if (c.driver === 'scenario' && (internal || c.source === 'mobilework-v1.1')) job.special_driver = id;
      else job.blockedReason = '同名专项用例的来源或驱动与内部数据集不符。';
    } else if (workbuddy && !hasAdapter) {
      job.blockedReason = 'WorkBuddy 需要包含原始素材与评分适配器的联合基线目录。';
    } else if (genericConversation) {
      job.generic_driver = c.driver;
    } else if (!workbuddy && !conversation.has(id) && !scenarios[id]) job.blockedReason = '本项目尚未为此用例配置前置动作和验收驱动。';
    if (conversation.has(id) && (c.driver !== 'conversation' || c.source !== 'mobilework-v1.1')) {
      job.blockedReason = '同名用例的来源或驱动与已支持的内部对话题不符。';
    }
    job.prompts = promptsFor(c, job, config);
    // Reject prompts with unresolved template placeholders (e.g. {{WEB_BASE_URL}}) before sending to model.
    if (!job.blockedReason && (conversation.has(id) || job.generic_driver)) {
      const unresolved = [...new Set(job.prompts.flatMap(p =>
        typeof p === 'string' ? [...p.matchAll(/\{\{[A-Z0-9_]+\}\}/g)].map(m => m[0]) : []
      ))];
      if (unresolved.length) {
        job.blockedReason = '题面包含未解析的模板占位符（' + unresolved.join(', ') + '），需配置对应测试前置环境后再运行。';
      }
    }
    // Give ordinary multi-turn dialogues a budget for each required turn.
    const rounds = (conversation.has(id) || job.generic_driver) ? Math.max(1, job.prompts.length) : 1;
    // A late, verified delegation can receive one bounded approval window.
    // Never extend an explicit dataset or user deadline.
    if(job.timeout_s==null && ['INT-02','INT-03'].includes(id))job.approval_grace_s=60;
    job.timeout_s ??= hasSpecialDriver(id) ? 600 : 180 * rounds;
    if (!Number.isSafeInteger(job.timeout_s) || job.timeout_s <= 0 || job.timeout_s * 1000 > 2147483647) throw new Error('题目超时配置无效 '+id);
    if ((conversation.has(id) || job.generic_driver) && !job.prompts.some(p=>typeof p==='string' && p.trim())) job.blockedReason = '对话用例缺少题面。';
    await mkdir(path.dirname(folder), {recursive:true});
    await mkdir(folder); // Existing run folders must never be overwritten.
    if (hasAdapter) {
      try {
        job.workbuddy_adapter = await sourceFile(root, 'workbuddy/adapter.py', root);
        const {stdout}=await exec(pythonPath ?? (process.platform==='win32'?'python':'python3'),[
          '-I','-X','utf8',job.workbuddy_adapter,'stage','--case-id',id,'--workspace',workspace,
        ],{timeout:90_000,windowsHide:true,maxBuffer:1024*1024});
        const fixture=JSON.parse(stdout);
        const resolvedWorkspace=await realpath(workspace).catch(()=>path.resolve(workspace));
        const resolvedFixtureWorkspace=fixture.workspace
          ? await realpath(fixture.workspace).catch(()=>path.resolve(fixture.workspace))
          : '';
        if (resolvedFixtureWorkspace!==resolvedWorkspace || !Array.isArray(fixture.prompts)
            || fixture.prompts.length!==1 || typeof fixture.prompts[0]!=='string' || !fixture.prompts[0].trim()
            || !/^[a-f0-9]{64}$/.test(fixture.workspace_sha256??'')) {
          throw new Error('适配器返回了无效的工作区、题面或素材指纹');
        }
        job.prompts=fixture.prompts;
        job.workbuddy_fixture=fixture;
        // Candidate files stay in the original task layout, official grading scans that layout.
        job.input_dir=workspace;
        job.output_dir=path.join(folder,'desktop-observed');
      } catch(error) {
        job.blockedReason='WorkBuddy 素材准备失败：'+String(error.message).split(/\r?\n/)[0];
      }
    }
    for (const dir of [job.input_dir,job.output_dir,job.peerWorkspace].filter(Boolean)) await mkdir(dir,{recursive:true});
    const assetRoot = root && path.resolve(root,c.asset_root ?? 'mobilework/');
    const inputNames = new Set();
    for (const rel of c.external_data || c.source === 'workbuddy-official' ? [] : c.input?.files ?? []) {
      const origin = await sourceFile(assetRoot,rel,root);
      const sourceName = path.basename(origin);
      const relative = rel.includes('/inputs/') ? rel.split('/inputs/').slice(1).join('/inputs/') : sourceName;
      const controllerOnly = !conversation.has(id) && !job.generic_driver && !['INT-02','INT-03','BND-OPS-02'].includes(id);
      const parent = job.permission_mode === 'default' ? path.join(folder,'approval-fixture') :
        job.generic_driver === 'protocol' ? job.workspace :
        controllerOnly ? path.join(folder,'fixtures') : job.input_dir;
      const target = path.join(parent,job.permission_mode === 'default' ? approvalFixtureName : relative);
      if (inputNames.has(target.toLowerCase())) throw new Error('素材路径冲突 '+rel);
      inputNames.add(target.toLowerCase());
      await mkdir(path.dirname(target),{recursive:true});
      await copyFile(origin,target);
      const digest = await sha256File(origin);
      if (await sha256File(target) !== digest) throw new Error('复制后的素材指纹不符 '+rel);
      job.inputs.push({source:rel,path:target,sha256:digest});
      if (fileTasks.has(id) || (job.generic_driver === 'conversation' && c.module === '01-files')) job.attachments.push(target);
      if (job.permission_mode === 'default') job.approval_file = target;
    }
    if (job.permission_mode === 'default') {
      job.approval_tool = 'read_document';
      await validateApprovalFixture(job);
    }
    const reference = c.expected?.reference ?? c.base_reference;
    if (reference && c.source !== 'workbuddy-official') {
      const origin = await sourceFile(assetRoot,reference,root);
      job.reference_path = path.join(folder,'reference.json');
      await copyFile(origin,job.reference_path);
      job.reference_sha256 = await sha256File(job.reference_path);
    }
    await writeFile(path.join(folder,'case.json'),JSON.stringify(c,null,2)+'\n');
    await writeFile(path.join(folder,'job.json'),JSON.stringify(job,null,2)+'\n');
    jobs.push(job);
  }
  return jobs;
}
