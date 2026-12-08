import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256File } from './hash.mjs';
import { hasSpecialDriver } from './special-cases.mjs';
import { recoveryCases, recoveryCaseIds } from './recovery-catalog.mjs';
import { builtinCases, builtinCaseIds } from './builtin-catalog.mjs';

export { gradeCase } from './grade.mjs';

const scenarios = {
  'INT-02': 'permission', 'INT-03': 'permission-deny', 'INT-04': 'workspace-switch-mid-turn'
};
const conversation = new Set(['SES-01', 'SES-02', 'FIL-01', 'FIL-02', 'FIL-03', 'FIL-21', 'OPS-C09', 'OPS-C03', 'OPS-C20']);
const fileTasks = new Set(['FIL-01', 'FIL-02', 'FIL-03', 'FIL-21']);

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

function promptsFor(c, job) {
  const prompts = [...(c.input?.prompts ?? (c.input?.prompt ? [c.input.prompt] : []))];
  if (c.case_id === 'SES-02') prompts.unshift('测试柜编号为 BOX-281，请回复收到。');
  return prompts.map(prompt => {
    const text = c.input.variant_prompt ? c.input.variant_prompt + '\n' + prompt : prompt;
    return text.replaceAll('{{INPUT_DIR}}', () => job.input_dir).replaceAll('{{OUTPUT_DIR}}', () => job.output_dir);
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
      timeout_s:config.caseTimeoutSeconds ?? c.benchmark?.timeout_s ?? (hasSpecialDriver(id) ? 600 : 180),
      inputs:[], attachments:[], expected:c.expected ?? {}, trace:c.trace ?? {},
      catalog_sha256:catalogHash, pythonPath:pythonPath ?? null,
    };
    const internal = builtinCaseIds.has(id);
    if (internal) {
      job.builtin_catalog_sha256 = builtinCatalogHash;
      job.transport = c.transport;
      if (recoveryCaseIds.includes(id)) job.recovery_catalog_sha256 = recoveryCatalogHash;
    }
    if (!Number.isSafeInteger(job.timeout_s) || job.timeout_s <= 0 || job.timeout_s * 1000 > 2147483647) throw new Error('题目超时配置无效 '+id);
    if (hasSpecialDriver(id)) {
      if (c.driver === 'scenario' && (internal || c.source === 'mobilework-v1.1')) job.special_driver = id;
      else job.blockedReason = '同名专项用例的来源或驱动与内部数据集不符。';
    } else if (!conversation.has(id) && !scenarios[id]) job.blockedReason = '本项目尚未为此用例配置前置动作和验收驱动。';
    if (conversation.has(id) && (c.driver !== 'conversation' || c.source !== 'mobilework-v1.1')) {
      job.blockedReason = '同名用例的来源或驱动与已支持的内部对话题不符。';
    }
    await mkdir(path.dirname(folder), {recursive:true});
    await mkdir(folder); // Existing run folders must never be overwritten.
    for (const dir of [job.input_dir,job.output_dir,job.peerWorkspace].filter(Boolean)) await mkdir(dir,{recursive:true});
    const assetRoot = root && path.resolve(root,c.asset_root ?? 'mobilework/');
    const inputNames = new Set();
    for (const rel of c.external_data || c.source === 'workbuddy-official' ? [] : c.input?.files ?? []) {
      const origin = await sourceFile(assetRoot,rel,root);
      const sourceName = path.basename(origin);
      const relative = rel.includes('/inputs/') ? rel.split('/inputs/').slice(1).join('/inputs/') : sourceName;
      const controllerOnly = !conversation.has(id) && !['INT-02','INT-03','BND-OPS-02'].includes(id);
      const parent = job.permission_mode === 'default' ? path.join(folder,'approval-fixture') :
        controllerOnly ? path.join(folder,'fixtures') : job.input_dir;
      const target = path.join(parent,relative);
      if (inputNames.has(target.toLowerCase())) throw new Error('素材路径冲突 '+rel);
      inputNames.add(target.toLowerCase());
      await mkdir(path.dirname(target),{recursive:true});
      await copyFile(origin,target);
      const digest = await sha256File(origin);
      if (await sha256File(target) !== digest) throw new Error('复制后的素材指纹不符 '+rel);
      job.inputs.push({source:rel,path:target,sha256:digest});
      if (fileTasks.has(id)) job.attachments.push(target);
      if (job.permission_mode === 'default') job.approval_file = target;
    }
    const reference = c.expected?.reference ?? c.base_reference;
    if (reference && c.source !== 'workbuddy-official') {
      const origin = await sourceFile(assetRoot,reference,root);
      job.reference_path = path.join(folder,'reference.json');
      await copyFile(origin,job.reference_path);
      job.reference_sha256 = await sha256File(job.reference_path);
    }
    job.prompts = promptsFor(c,job);
    if (conversation.has(id) && !job.prompts.some(p=>typeof p==='string' && p.trim())) job.blockedReason = '对话用例缺少题面。';
    await writeFile(path.join(folder,'case.json'),JSON.stringify(c,null,2)+'\n');
    await writeFile(path.join(folder,'job.json'),JSON.stringify(job,null,2)+'\n');
    jobs.push(job);
  }
  return jobs;
}
