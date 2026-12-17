#!/usr/bin/env node
/**
 * 默认仅调用在线取消登记接口。--purge 在桌面退出后清理历史登记及目录。
 */
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { lockClient } from '../src/lock.mjs';
import { resolvePurgeTarget } from '../src/qa-purge-target.mjs';
import { purgeQaWorkspaces } from '../src/qa-purge.mjs';
import { loadConfig } from '../src/config.mjs';
import { inspectProduct, requireDesktopRuntime, verifyDesktopRuntime } from '../src/product.mjs';
import { connectDev } from '../src/dev-client.mjs';
import { filterRemovableQaWorkspaces } from '../src/workspace-cleanup-prompt.mjs';

const YES = new Set(['y', 'yes', '是', '1']);
const qaPattern = /^QA [\w-]+(?: B)? [\da-f]{8}$/;

const usage = `node scripts/clean-qa-workspaces.mjs [--config config.coverage-100.json] [--client-root <dir>]
  默认在线取消历史 QA 登记，文件保留。--dry-run 仅预览，--yes 跳过确认。
  --purge        客户端退出后，永久清除历史 QA 登记、授权、属主和目录
  --verify-only  只读核验彻底清理结果，有残留时退出码为 2
  --server-config <账号的 config/server.json>  多个账号时需指定
  --runs-dir <旧包的 runs 目录>  同时查找取消登记后遗留的工作区，可重复`;

async function askConfirm(promptText) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(promptText);
  } finally {
    rl.close();
  }
}

async function main() {
  const {values} = parseArgs({options:{
    config:{type:'string',default:'config.json'},'client-root':{type:'string'},
    yes:{type:'boolean',short:'y'},help:{type:'boolean',short:'h'},
    'dry-run':{type:'boolean'},purge:{type:'boolean'},'verify-only':{type:'boolean'},
    'server-config':{type:'string'},'runs-dir':{type:'string',multiple:true},
  }});
  if (values.help) return console.log(usage);
  const opts={yes:values.yes,dryRun:values['dry-run']};
  const config=await loadConfig(values.config,values['client-root']?{clientRoot:values['client-root']}:{});
  if (values.purge || values['verify-only']) {
    if (values['verify-only'] && opts.dryRun) throw Error('--verify-only 与 --dry-run 只能选一个');
    const release=await lockClient(config.cdpUrl);
    try {
      const target=await resolvePurgeTarget(config,values['server-config']);
      const result=await purgeQaWorkspaces(config,target,{
        dryRun:opts.dryRun,verifyOnly:values['verify-only'],runsDirs:values['runs-dir'],
        confirm:async prompt=>opts.yes || (process.stdin.isTTY && process.stdout.isTTY &&
          YES.has((await askConfirm(prompt)).trim().toLowerCase())),
      });
      if (!result.ok) process.exitCode=2;
      return;
    } finally {await release();}
  }
  if (values['server-config'] || values['runs-dir']) throw Error('指定清理范围需用 --purge 或 --verify-only');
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
    console.log(`在线清理完成，尝试移除 ${removed}，接口报错 ${failed}，可见列表仍残留 ${stillPresent}，当前剩余工作空间总数 ${after.items.length}。磁盘目录保留。`);
    if (failed || stillPresent) process.exitCode=2;
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error('清理失败：' + (error?.message ?? error));
  process.exit(1);
});
