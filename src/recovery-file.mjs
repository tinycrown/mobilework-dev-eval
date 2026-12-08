import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL('./recovery-file-fixture.mjs', import.meta.url));
const receiptName = 'file-recovery.json';

const localCases = {
  'FILE-RETRY-PARTIAL': {
    scope: '真实附件组装与隔离工作区服务，验证部分失败和同会话重试的持久化路径、内容与顺序',
    checks: {
      partialFailureStopsPayloadAndRetainsOnlyUploadedA: '首发 A 成功、B 返回 413，组装中止并仅保留 A',
      retryCarriesBothOriginalFilesInOrder: '重试两文件按原顺序关联且内容哈希相同',
      retryReusesSuccessfulUploadWithoutDuplicate: '重试复用 A 原路径且不重复落盘',
    },
  },
  'FILE-OUTBOX-COLLISION': {
    scope: '隔离目录调用真实 result_file 登记器，验证同源并发、串行重试及不同文件并行',
    checks: {
      outboxConcurrentBothReceiptsStable: '同一目标的并发登记回执有效、交付键及字节一致',
      outboxSerialPathVariantKeepsIdentity: '串行重试的绝对与相对路径指向同一产物',
      outboxDistinctSourcesWithSameNameCanRunInParallel: '不同目录的同名文件可以并发且内容独立',
    },
  },
  'FILE-DELIVERY-HTTP': {
    scope: '真实登记器与隔离工作区服务，使用合成会话 transcript 验证产物 HTTP',
    checks: {
      registeredOnlyOnceInSession: '会话产物由空清单变为单条同源登记',
      sourceListingPreviewAndDownloadAgreeWithDisk: '预览、raw 与按 ID 下载内容均匹配磁盘 SHA-256',
    },
  },
};

function appendChecks(spec, report, special) {
  for (const [name, label] of Object.entries(spec.checks)) {
    const check = report?.checks?.[name];
    const status = check?.passed === true ? 'passed' : check?.passed === false ? 'failed' : 'unverified';
    const detail = name === 'outboxConcurrentBothReceiptsStable' && check?.observed
      ? '失败对数 ' + check.observed.failures + '/' + check.observed.pairs + '，出现 rename EPERM ' + check.observed.pairsWithRenameEperm + ' 对。'
      : undefined;
    special.checks.push({ label, status, ...(detail ? { detail } : {}) });
  }
}

export async function runRecoveryFile(job, row, context) {
  if (job.case_id === 'FILE-DESKTOP-E2E') {
    const { runRecoveryFileDesktop } = await import('./recovery-file-desktop.mjs');
    return runRecoveryFileDesktop(job, row, context);
  }
  const spec = localCases[job.case_id];
  if (!spec) throw Error('未知文件恢复用例 ' + job.case_id);
  const { config, signal, save } = context;
  const special = row.special = { scope: spec.scope, checks: [], artifacts: [], missing: [] };
  const standardBun = path.join(config.clientRoot, 'apps/desktop/resources/sidecars', process.platform === 'win32' ? 'bun.exe' : 'bun');
  const bun = config.bunPath ?? ((await stat(standardBun).catch(() => null))?.isFile() ? standardBun : 'bun');
  const receipt = path.join(job.folder, receiptName);
  let executionError;
  try {
    await exec(bun, [fixture, config.clientRoot, job.folder, job.case_id,
      String(job.expected?.oracle?.concurrentPairs ?? 12)], { cwd: job.folder, signal, windowsHide: true, maxBuffer: 1_000_000 });
  } catch (error) {
    executionError = error;
  }
  let report;
  try {
    report = JSON.parse(await readFile(receipt, 'utf8'));
    if (report.caseId !== job.case_id) throw Error('专项收据用例 ID 不一致');
  } catch (error) {
    appendChecks(spec, null, special);
    special.missing.push('未取得本轮有效文件恢复收据');
    await save();
    signal.throwIfAborted();
    if (executionError?.code === 'ENOENT') throw Object.assign(Error('找不到客户端随包 Bun，且 PATH 中无 bun'), { blocked: true });
    const lastLine = String(executionError?.stderr ?? '').trim().split(/\r?\n/).find(line => /error:/i.test(line));
    throw Error(lastLine || error.message, { cause: executionError });
  }
  special.artifacts.push(receiptName);
  appendChecks(spec, report, special);
  if (report.error || report.cleanupError) {
    special.missing.push((report.errorStep ?? 'fixture') + ' ' + (report.error ?? report.cleanupError));
  }
  await save();
  signal.throwIfAborted();
  if (report.error || report.cleanupError) throw Error('文件恢复驱动未完成：' + (report.error ?? report.cleanupError));
  // A nonzero fixture exit with a failed check is a valid business verdict.
  if (executionError && !special.checks.some(check => check.status === 'failed')) throw executionError;
}
