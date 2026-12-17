#!/usr/bin/env node
/**
 * 显式清理客户端里遗留的历史 QA 工作区登记（跨目录、只取消登记、不删除磁盘文件）。
 * 用法：
 *   node scripts/clean-qa-workspaces.mjs --config config.coverage-100.json [--dry-run] [--yes]
 */
import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../src/config.mjs';
import { inspectProduct, requireDesktopRuntime, verifyDesktopRuntime } from '../src/product.mjs';
import { connectDev } from '../src/dev-client.mjs';
import { filterRemovableQaWorkspaces } from '../src/workspace-cleanup-prompt.mjs';

const YES = new Set(['y', 'yes', '是', '1']);
const qaPattern = /^QA [\w-]+(?: B)? [\da-f]{8}$/;

function parseArgs(argv) {
  const opts = { config: 'config.json', clientRoot: null, yes: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' && argv[i + 1]) opts.config = argv[++i];
    else if (arg === '--client-root' && argv[i + 1]) opts.clientRoot = argv[++i];
    else if (arg === '--yes' || arg === '-y') opts.yes = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/clean-qa-workspaces.mjs [--config config.coverage-100.json] [--client-root <dir>] [--dry-run] [--yes]');
      process.exit(0);
    }
  }
  return opts;
}

async function askConfirm(promptText) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(promptText);
  } finally {
    rl.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const config = await loadConfig(opts.config);
  if (opts.clientRoot) config.clientRoot = opts.clientRoot;
  const controller = new AbortController();
  const { signal } = controller;

  const product = await inspectProduct(config, { live: true, signal });
  requireDesktopRuntime(product);
  const client = await connectDev({ ...config, product }, { signal });
  try {
    await verifyDesktopRuntime(config, product, signal);
    const { items } = await client.listQaWorkspaces(signal);
    const candidates = filterRemovableQaWorkspaces(items).filter(w => qaPattern.test(w.name));
    console.log(`当前客户端共登记 ${items.length} 个工作空间，其中符合历史 QA 命名规范的可取消登记项有 ${candidates.length} 个。`);
    if (!candidates.length) return;
    for (const w of candidates.slice(0, 20)) {
      console.log(`  - ${w.name} (${w.id}) -> ${w.path}`);
    }
    if (candidates.length > 20) {
      console.log(`  ... 其余 ${candidates.length - 20} 个省略`);
    }
    if (opts.dryRun) {
      console.log('已开启 --dry-run，未执行取消登记。');
      return;
    }
    if (!opts.yes) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error('非交互终端未指定 --yes，已取消操作。');
        process.exitCode = 2;
        return;
      }
      const answer = await askConfirm(`确认取消这 ${candidates.length} 个历史 QA 工作区登记？磁盘文件会保留。[y/N] `);
      if (!YES.has(String(answer ?? '').trim().toLowerCase())) {
        console.log('已取消，未做任何修改。');
        return;
      }
    }
    await verifyDesktopRuntime(config, product, signal);
    let removed = 0;
    let failed = 0;
    for (const w of candidates) {
      try {
        const res = await client.removeQaWorkspace(w.id, signal);
        if (res?.ok === false || res?.deleted === false) failed++;
        else removed++;
      } catch (err) {
        failed++;
        console.error(`  移除失败 ${w.name} (${w.id}): ${err?.message ?? err}`);
      }
    }
    const after = await client.listQaWorkspaces(signal);
    const remaining = new Set(after.items.map(w => w.id));
    const stillPresent = candidates.filter(w => remaining.has(w.id)).length;
    console.log(`清理完成：尝试移除 ${removed}，接口报错 ${failed}，复查仍残留 ${stillPresent}，当前剩余工作空间总数 ${after.items.length}。`);
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error('清理失败：' + (error?.message ?? error));
  process.exit(1);
});
