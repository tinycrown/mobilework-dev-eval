import { createInterface } from 'node:readline/promises';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { cleanText } from './storage.mjs';

const YES_ANSWERS = new Set(['y', 'yes', '是', '1']);
export const WORKSPACE_WARN_THRESHOLD = 10;
const samePath = (a,b) => path.relative(a,b) === '';
const errorMessage = error => cleanText(error?.message ?? error);

function formatExcessWorkspaceWarning({ total, qaTotal, removable, threshold }) {
  if (!Number.isFinite(total) || total <= threshold) return null;
  const unownedQa = Math.max(0, qaTotal - removable);
  if (removable > 0) {
    const extra = unownedQa > 0
      ? `；另有 ${unownedQa} 个来自其他目录或未结算批次的 QA 工作空间，不会自动删除，建议在客户端手动清理。`
      : '。';
    return `提示：当前客户端共登记 ${total} 个工作空间（超过建议上限 ${threshold} 个，其中 QA 前缀 ${qaTotal} 个，本目录已核验可自动清理 ${removable} 个），过多工作空间会导致轮询拥塞和卡顿${extra}`;
  }
  return `提示：当前客户端共登记 ${total} 个工作空间（超过建议上限 ${threshold} 个，其中 QA 前缀 ${qaTotal} 个，本目录可自动清理 0 个）。过多工作空间会导致轮询拥塞和卡顿，建议先在客户端清理历史工作空间或重置 dev 用户目录后再跑全量。`;
}

export function qaWorkspaceName(row, peer = false) {
  return 'QA ' + row.case_id + (peer ? ' B ' : ' ') + row.run_id.slice(0, 8);
}

// This only narrows the inventory. A name prefix never authorizes removal.
export function filterRemovableQaWorkspaces(items) {
  if (!Array.isArray(items)) return [];
  const ids = new Set(), duplicates = new Set();
  for (const w of items) {
    if (ids.has(w?.id)) duplicates.add(w?.id);
    ids.add(w?.id);
  }
  return items.filter(w => w && !duplicates.has(w.id) && !w.isDefault && w.workspaceType === 'local' &&
    typeof w.id === 'string' && /^[\w-]+$/.test(w.id) &&
    typeof w.name === 'string' && w.name.startsWith('QA ') &&
    typeof w.path === 'string' && path.isAbsolute(w.path));
}

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

// A previous run must be closed and both its summary and per-case receipt must agree.
// The current run uses its in-memory rows, never data from another run's directory.
async function ownedWorkspaces(items, {outputDir, runDir, rows, excludeIds = []}, signal) {
  const root = await realpath(runDir ?? outputDir);
  const eligible = [], runs = new Map(), excluded = new Set(excludeIds);
  const current = runDir && new Map(rows.map(row => [row.case_id, row]));
  for (const w of filterRemovableQaWorkspaces(items)) {
    signal?.throwIfAborted();
    const name = /^QA ([\w-]+)(?: B)? [\da-f]{8}$/.exec(w.name);
    if (!name || excluded.has(w.id)) continue;
    if (current && !current.has(name[1])) continue;
    try {
      const actual = await realpath(w.path);
      const parts = path.relative(root, actual).split(path.sep);
      const runId = runDir ? path.basename(root) : parts.shift();
      const [cases, caseId, leaf] = parts;
      if (parts.length !== 3 || cases !== 'cases' || caseId !== name[1] ||
          !['workspace','workspace-B'].includes(leaf) || !runId || runId === '..' || path.isAbsolute(runId)) continue;
      const folder = runDir ? root : path.join(root, runId);
      if (!samePath(actual, path.join(folder,'cases',caseId,leaf))) continue;
      let row;
      if (runDir) {
        row = current.get(caseId);
      } else {
        if (!runs.has(runId)) runs.set(runId, await readJson(path.join(folder,'run.json')));
        const run = runs.get(runId);
        if (run.runId !== runId || !run.ended_at || !['completed','stopped'].includes(run.status)) continue;
        const summary = run.cases?.find(c => c.case_id === caseId);
        if (summary?.status !== 'completed') continue;
        row = await readJson(path.join(folder,'cases',caseId,'result.json'));
        if (row.run_id !== summary.run_id) continue;
      }
      const peer = leaf === 'workspace-B';
      const id = peer ? row?.peerWorkspaceId : row?.workspaceId;
      const created = peer ? row?.peerWorkspaceCreated : row?.workspaceCreated;
      if (id !== w.id || created === false || (runDir && created !== true) ||
          row.case_id !== caseId || row.status !== 'completed' ||
          (row.desktop_transition_guard && row.desktop_transition_guard.status !== 'resolved') ||
          typeof row.run_id !== 'string' || !/^[a-f0-9]{8}-/i.test(row.run_id) ||
          w.name !== qaWorkspaceName(row,peer)) continue;
      const expected = peer ? path.join(path.dirname(row.workspace),leaf) : row.workspace;
      if (!samePath(actual, await realpath(expected))) continue;
      eligible.push({id:w.id, name:w.name, path:actual});
    } catch {
      // Missing files, broken symlinks and unreadable receipts cannot prove ownership.
      continue;
    }
  }
  return eligible;
}

async function defaultAsk(question, signal) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question, signal ? { signal } : undefined);
  } finally {
    rl.close();
  }
}

function checkInterrupt(error, signal) {
  signal?.throwIfAborted();
  if (error?.code === 'DESKTOP_TARGET_CHANGED') throw error;
}

async function inventory(client, signal) {
  signal?.throwIfAborted();
  const {items} = await client.listQaWorkspaces(signal);
  if (!Array.isArray(items) || items.some(w => typeof w?.id !== 'string' || !w.id)) {
    throw Error('工作区登记列表或 ID 不完整');
  }
  return items;
}

async function removeSelected(client, selected, signal) {
  const receipts = [];
  let items;
  for (const candidate of selected) {
    signal?.throwIfAborted();
    const {id} = candidate;
    try {
      // Refresh after interactive confirmation. Each DELETE returns the updated registry.
      items ??= await inventory(client, signal);
      const current = filterRemovableQaWorkspaces(items).find(w => w.id === id);
      if (!current || current.name !== candidate.name || !samePath(await realpath(current.path), candidate.path)) {
        receipts.push({id, status:'protected'});
        continue;
      }
      const deleteStartedAt = Date.now();
      const response = await client.removeQaWorkspace(id, signal);
      items = Array.isArray(response?.items) ? response.items : undefined;
      receipts.push({id, deleteStartedAt, deleteReturnedAt:Date.now(), deleted:response?.deleted, persisted:response?.persisted,
        status:response?.ok === false || response?.deleted === false ? 'failed' : 'unverified'});
    } catch (error) {
      checkInterrupt(error, signal);
      items = undefined;
      receipts.push({id, status:'unverified', error:errorMessage(error)});
    }
  }

  // Check the unfiltered ID set: a rename or a change of default is not a deletion.
  let remaining, verificationError;
  try {
    remaining = new Set((await inventory(client,signal)).map(w => w.id));
  } catch (error) {
    checkInterrupt(error, signal);
    verificationError = errorMessage(error);
  }
  for (const receipt of receipts) {
    if (!remaining || receipt.status !== 'unverified') continue;
    if (remaining.has(receipt.id)) receipt.status = 'failed';
    else if (receipt.deleted === true && receipt.persisted === true) receipt.status = 'removed';
  }
  const count = status => receipts.filter(r => r.status === status).length;
  const removed = count('removed'), failed = count('failed'), unverified = count('unverified'), protectedCount = count('protected');
  let action = 'protected';
  if (removed === receipts.length) action = 'cleaned';
  else if (removed) action = 'partial';
  else if (unverified) action = 'unverified';
  else if (failed) action = 'remove-failed';
  return {action, removed, failed, unverified, protectedCount, receipts, verificationError};
}

async function cleanup({client, config, signal, log, ask, isInteractive, scope, details, verifyRuntime}) {
  const threshold = Number.isInteger(config?.workspaceWarnThreshold) && config.workspaceWarnThreshold > 0
    ? config.workspaceWarnThreshold : WORKSPACE_WARN_THRESHOLD;
  const isStartup = !scope.runDir;
  if (config?.cleanWorkspaces === false) {
    if (isStartup && client?.listQaWorkspaces) {
      try {
        const items = await inventory(client, signal);
        const qaTotal = filterRemovableQaWorkspaces(items).length;
        details.total = items.length;
        details.qaTotal = qaTotal;
        const warning = formatExcessWorkspaceWarning({ total: items.length, qaTotal, removable: 0, threshold });
        if (warning) {
          details.excessWarning = warning;
          log(warning);
        }
      } catch (error) {
        checkInterrupt(error, signal);
      }
    }
    return {...details, action:'skipped-by-flag'};
  }
  if (!client?.listQaWorkspaces || !client?.removeQaWorkspace) return {...details, action:'unsupported'};
  let selected, qaTotal = 0;
  try {
    const items = await inventory(client, signal);
    details.total = items.length;
    qaTotal = filterRemovableQaWorkspaces(items).length;
    details.qaTotal = qaTotal;
    selected = await ownedWorkspaces(items, scope, signal);
    details.qaCount = selected.length;
  } catch (error) {
    checkInterrupt(error, signal);
    log('读取 QA 工作区或核验归属失败，跳过清理。' + errorMessage(error));
    return {...details, action:'list-failed', error:errorMessage(error)};
  }
  if (isStartup) {
    const warning = formatExcessWorkspaceWarning({ total: details.total, qaTotal, removable: selected.length, threshold });
    if (warning) {
      details.excessWarning = warning;
      log(warning);
    }
  }
  if (!selected.length) return {...details, action:'none'};

  if (isStartup && config.cleanWorkspaces !== true) {
    if (!isInteractive) {
      log('当前为非交互终端，保留历史 QA 工作区。可用 --clean-workspaces 清理已核验的历史登记。');
      return {...details, action:'skipped-noninteractive'};
    }
    if (!details.excessWarning) {
      log('检测到 ' + selected.length + ' 个已核验的历史 QA 工作区，过多工作区可能导致轮询拥塞。');
    }
    const answer = await ask('是否取消这 ' + selected.length + ' 个历史 QA 登记？磁盘文件会保留。[y/N] ', signal);
    if (!YES_ANSWERS.has(String(answer ?? '').trim().toLowerCase())) {
      log('已保留历史 QA 工作区，继续开始测试。');
      return {...details, action:'kept'};
    }
  }
  if (!scope.runDir) details.source = config.cleanWorkspaces ? 'flag' : 'prompt';
  // The process may have changed while waiting for the user's answer.
  await verifyRuntime?.(signal);
  const result = await removeSelected(client, selected, signal);
  const label = scope.runDir ? '第 ' + details.completedDesktopCount + ' 个桌面用例后' : '启动前';
  log(label + '清理 QA 登记，确认移除 ' + result.removed + '，失败 ' + result.failed +
    '，未确认 ' + result.unverified + '，受保护 ' + result.protectedCount + '。');
  return {...details, ...result, verifiedAt:Date.now()};
}

export async function checkStartupWorkspaceCount({
  client, config = {}, signal, log = console.log,
} = {}) {
  if (!client?.listQaWorkspaces) return null;
  const threshold = Number.isInteger(config?.workspaceWarnThreshold) && config.workspaceWarnThreshold > 0
    ? config.workspaceWarnThreshold : WORKSPACE_WARN_THRESHOLD;
  try {
    const items = await inventory(client, signal);
    const qaTotal = filterRemovableQaWorkspaces(items).length;
    const warning = formatExcessWorkspaceWarning({ total: items.length, qaTotal, removable: 0, threshold });
    if (warning) log(warning);
    return { total: items.length, qaTotal, ...(warning ? { excessWarning: warning } : {}) };
  } catch (error) {
    checkInterrupt(error, signal);
    return null;
  }
}

export function promptAndCleanWorkspaces({
  client, config = {}, signal, log = console.log, ask = defaultAsk, verifyRuntime,
  isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
} = {}) {
  return cleanup({client,config,signal,log,ask,isInteractive,verifyRuntime,scope:{outputDir:config.outputDir},details:{}});
}

export function cleanPeriodicWorkspaces({
  client, signal, runDir, rows = [], excludeIds = [], log = console.log, completedDesktopCount = 0, interval = 2, verifyRuntime,
} = {}) {
  if (!runDir) throw Error('周期清理需要本批目录');
  return cleanup({client,signal,log,verifyRuntime,scope:{runDir,rows,excludeIds},details:{completedDesktopCount,interval,at:Date.now()}});
}
