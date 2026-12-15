import { createInterface } from 'node:readline/promises';

const YES_ANSWERS = new Set(['y', 'yes', '是', '1']);

export function filterRemovableQaWorkspaces(items) {
  if (!Array.isArray(items)) return [];
  return items.filter(w =>
    w &&
    !w.isDefault &&
    w.workspaceType !== 'remote' &&
    typeof w.id === 'string' && w.id.length > 0 &&
    typeof w.name === 'string' && w.name.startsWith('QA ')
  ).map(w => ({ id: w.id, name: w.name, path: typeof w.path === 'string' ? w.path : null }));
}

async function defaultAsk(question, signal) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question, signal ? { signal } : undefined);
  } finally {
    rl.close();
  }
}

export async function promptAndCleanWorkspaces({
  client,
  config = {},
  signal,
  log = console.log,
  ask = defaultAsk,
  isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
} = {}) {
  if (!client || typeof client.listQaWorkspaces !== 'function' || typeof client.removeQaWorkspaces !== 'function') {
    return { action: 'unsupported' };
  }
  if (config.cleanWorkspaces === false) {
    return { action: 'skipped-by-flag' };
  }

  let inventory;
  try {
    inventory = await client.listQaWorkspaces(signal);
  } catch (error) {
    signal?.throwIfAborted();
    log('提示：读取历史 QA 工作区列表失败（' + (error?.message ?? String(error)) + '），跳过清理直接继续测试。');
    return { action: 'list-failed', error: error?.message ?? String(error) };
  }

  const qaList = filterRemovableQaWorkspaces(inventory?.qaWorkspaces ?? inventory?.items ?? []);
  const total = Number.isFinite(inventory?.total) ? inventory.total : qaList.length;
  if (qaList.length === 0) {
    return { action: 'none', total, qaCount: 0 };
  }

  let shouldClean = false;
  let source = 'prompt';
  if (config.cleanWorkspaces === true) {
    shouldClean = true;
    source = 'flag';
  } else if (!isInteractive) {
    log(`检测到客户端已有 ${qaList.length} 个历史 QA 工作区登记（总计 ${total} 个）。当前为非交互终端，已跳过清理提示（可传 --clean-workspaces 自动清理）。`);
    return { action: 'skipped-noninteractive', total, qaCount: qaList.length };
  } else {
    log(`检测到客户端已有 ${qaList.length} 个历史 QA 工作区登记（总计 ${total} 个，过多工作区可能导致轮询拥塞）。`);
    const answer = await ask(
      '是否先清理历史 QA 工作区登记后再开始测试？（仅取消 QA 工作区登记，不删除磁盘文件与个人工作区）[y/N]: ',
      signal,
    );
    shouldClean = YES_ANSWERS.has(String(answer ?? '').trim().toLowerCase());
  }

  if (!shouldClean) {
    log('已保留历史 QA 工作区，继续开始测试。');
    return { action: 'kept', total, qaCount: qaList.length };
  }

  log(`正在清理 ${qaList.length} 个历史 QA 工作区登记...`);
  const result = await client.removeQaWorkspaces(qaList.map(item => item.id), signal);
  const removed = Number(result?.removed ?? 0);
  const failed = Number(result?.failed ?? 0);
  log(`历史 QA 工作区清理完成：成功 ${removed} 个${failed ? `，失败 ${failed} 个` : ''}（个人工作区与磁盘文件均已保留）。`);
  return {
    action: 'cleaned',
    source,
    total,
    qaCount: qaList.length,
    removed,
    failed,
  };
}

export async function cleanPeriodicWorkspaces({
  client,
  signal,
  excludeIds = [],
  log = console.log,
  completedDesktopCount = 0,
  interval = 10,
} = {}) {
  if (!client || typeof client.listQaWorkspaces !== 'function' || typeof client.removeQaWorkspaces !== 'function') {
    return { action: 'unsupported', completedDesktopCount, interval };
  }
  const excluded = new Set((excludeIds ?? []).filter(Boolean));
  let inventory;
  try {
    inventory = await client.listQaWorkspaces(signal);
  } catch (error) {
    signal?.throwIfAborted();
    log(`周期清理提示：第 ${completedDesktopCount} 个桌面用例后读取工作区列表失败（${error?.message ?? String(error)}），跳过本次清理继续续跑。`);
    return { action: 'list-failed', completedDesktopCount, interval, error: error?.message ?? String(error) };
  }

  const qaList = filterRemovableQaWorkspaces(inventory?.qaWorkspaces ?? inventory?.items ?? [])
    .filter(item => !excluded.has(item.id));
  const total = Number.isFinite(inventory?.total) ? inventory.total : qaList.length;
  if (qaList.length === 0) {
    return { action: 'none', completedDesktopCount, interval, total, qaCount: 0 };
  }

  log(`已完成 ${completedDesktopCount} 个桌面用例（每 ${interval} 题自动清理），正在清理 ${qaList.length} 个历史 QA 工作区登记后继续续跑...`);
  try {
    const result = await client.removeQaWorkspaces(qaList.map(item => item.id), signal);
    const removed = Number(result?.removed ?? 0);
    const failed = Number(result?.failed ?? 0);
    log(`周期工作区清理完成：成功 ${removed} 个${failed ? `，失败 ${failed} 个` : ''}（磁盘文件与个人工作区已保留），继续下一题。`);
    return {
      action: 'cleaned',
      completedDesktopCount,
      interval,
      total,
      qaCount: qaList.length,
      removed,
      failed,
      at: Date.now(),
    };
  } catch (error) {
    signal?.throwIfAborted();
    log(`周期清理提示：清理工作区时发生异常（${error?.message ?? String(error)}），跳过本次清理继续续跑。`);
    return {
      action: 'remove-failed',
      completedDesktopCount,
      interval,
      total,
      qaCount: qaList.length,
      error: error?.message ?? String(error),
    };
  }
}
