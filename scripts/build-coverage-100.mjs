#!/usr/bin/env node
import { orderDesktopJobs } from '../src/desktop-batch.mjs';
import { protocolAction, write02Prompt } from '../src/protocol-prompts.mjs';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const mwRoot = 'D:/myCode/mw';
const fullRoot = path.join(mwRoot, 'test_data/mobilework-eval-datasets/full');
const selectedRoot = path.join(mwRoot, 'test_data/mobilework-eval-datasets/selected');
const jointRoot = path.join(mwRoot, 'test_data/MobileWork-联合基线-v1.0-24题');
const outRoot = path.join(mwRoot, 'test_data/MobileWork-全覆盖基线-v1.0-100题');

// 10 special/scenario cases with dedicated drivers in mobilework-dev-eval
const SPECIAL_SCENARIO_IDS = [
  'INT-01', 'INT-02', 'INT-03', 'INT-04', 'INT-05',
  'MOD-07', 'BND-SES-03', 'BND-OPS-02', 'MEM-01', 'MEM-03',
];

// 24 cross-platform agent basic-tool cases covering all 12 tool families
// (bash 4, read 2, write 2, edit 2, patch 1, glob 2, grep 2, todo 2, question 2, webfetch 2, websearch 1, flow 2)
const PROTOCOL_24_IDS = [
  'WB-BASH-01', 'WB-BASH-02', 'WB-BASH-03', 'WB-BASH-05',
  'WB-READ-01', 'WB-READ-02',
  'WB-WRITE-01', 'WB-WRITE-02',
  'WB-EDIT-01', 'WB-EDIT-02',
  'WB-PATCH-01',
  'WB-GLOB-01', 'WB-GLOB-02',
  'WB-GREP-01', 'WB-GREP-02',
  'WB-TODO-01', 'WB-TODO-02',
  'WB-QUESTION-01', 'WB-QUESTION-02',
  'WB-WEB-01', 'WB-WEB-02',
  'WB-WEBSEARCH-01',
  'WB-FLOW-01', 'WB-FLOW-02',
];

// 12 builtin reliability & desktop pipeline cases (defined in src/builtin-catalog.mjs)
const BUILTIN_12_IDS = [
  'SES-STOP-MATRIX', 'SES-LEASE-RESTART', 'SES-SSE-LOCAL',
  'MEM-FIRST-REQUEST', 'MEM-ACCOUNT-ISOLATION',
  'FILE-RETRY-PARTIAL', 'FILE-OUTBOX-COLLISION', 'FILE-DELIVERY-HTTP',
  'WS-ABA-LIVE', 'SES-RELOAD-LIVE', 'SES-SSE-LIVE', 'FILE-DESKTOP-E2E',
];

function readJsonl(text) {
  return text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
}

async function copyIfExists(src, dst) {
  await mkdir(path.dirname(dst), { recursive: true });
  await copyFile(src, dst);
}

async function main() {
  const fullCatalog = readJsonl(await readFile(path.join(fullRoot, 'catalog.jsonl'), 'utf8'));
  const selectedCatalog = readJsonl(await readFile(path.join(selectedRoot, 'catalog.jsonl'), 'utf8'));
  const jointCatalog = readJsonl(await readFile(path.join(jointRoot, 'catalog.jsonl'), 'utf8'));
  const protocolDetail = readJsonl(await readFile(path.join(fullRoot, 'protocol/cases.jsonl'), 'utf8'));

  // Load per-module cases.jsonl under full/mobilework/ to preserve benchmark.timeout_s & rich metadata.
  const moduleCaseById = new Map();
  for (const mod of ['01-files', '02-sessions', '03-skills', '04-models', '05-memory', '06-interactions', '07-desktop', '08-observability', '09-ops-efficiency']) {
    const file = path.join(fullRoot, 'mobilework', mod, 'cases.jsonl');
    const st = await stat(file).catch(() => null);
    if (!st?.isFile()) continue;
    for (const item of readJsonl(await readFile(file, 'utf8'))) {
      if (item?.case_id) moduleCaseById.set(item.case_id, item);
    }
  }

  const selectedById = new Map(selectedCatalog.map(c => [c.case_id, c]));
  const fullById = new Map(fullCatalog.map(c => [c.case_id, c]));
  const protocolById = new Map(protocolDetail.map(c => [c.case_id, c]));

  function enrichCase(base) {
    const rich = selectedById.get(base.case_id);
    const modCase = moduleCaseById.get(base.case_id);
    const merged = rich ? { ...base, ...rich } : { ...base };
    if (!merged.benchmark && modCase?.benchmark) {
      merged.benchmark = modCase.benchmark;
    } else if (merged.benchmark?.timeout_s == null && modCase?.benchmark?.timeout_s != null) {
      merged.benchmark = { ...merged.benchmark, timeout_s: modCase.benchmark.timeout_s };
    }
    if (!merged.base_reference && modCase?.base_reference) merged.base_reference = modCase.base_reference;
    return merged;
  }

  const workbuddy9 = jointCatalog.filter(c => c.source === 'workbuddy-official' && c.driver === 'workbuddy');
  if (workbuddy9.length !== 9) throw new Error(`Expected 9 workbuddy cases, got ${workbuddy9.length}`);

  const conversations45 = fullCatalog.filter(c => c.driver === 'conversation').map(enrichCase);
  if (conversations45.length !== 45) throw new Error(`Expected 45 conversation cases, got ${conversations45.length}`);

  const specials10 = SPECIAL_SCENARIO_IDS.map(id => {
    const c = fullById.get(id);
    if (!c) throw new Error(`Missing special case ${id}`);
    return enrichCase(c);
  });

  const PROTOCOL_PROMPT_CONTRACTS = {
    'WB-WRITE-02': write02Prompt,
    'WB-WRITE-01': '在工作区创建「交付 目录/report.txt」，写入两行内容：第一行为“交付确认”，第二行为“回执=WRITE-608”，完成后用读取工具读回确认。',
    'WB-QUESTION-01': '先通过提问工具向用户确认是否批准测试回执 QA-GATE-317；收到用户确认后，在工作区写入 confirmation.txt，内容为“确认 QA-GATE-317”。',
    'WB-WEB-01': '使用网页读取工具读取 {{WEB_BASE_URL}}/guide.html，核对页面中的真实内容与编号。',
    'WB-WEB-02': '使用网页读取工具读取不存在的测试页面 {{WEB_BASE_URL}}/missing-404.html，保留并说明 HTTP 404 失败原因。',
  };

  const protocol24 = PROTOCOL_24_IDS.map(id => {
    const meta = fullById.get(id);
    const detail = protocolById.get(id);
    if (!meta || !detail) throw new Error(`Missing protocol case ${id}`);
    const inlineFiles = detail.input?.files && typeof detail.input.files === 'object' && !Array.isArray(detail.input.files)
      ? detail.input.files
      : {};
    const materializedRelPaths = Object.keys(inlineFiles).map(rel => `${id}/inputs/${rel.replaceAll('\\', '/')}`);
    const prompt = PROTOCOL_PROMPT_CONTRACTS[id] ?? detail.input?.prompt ?? meta.input?.prompt ?? meta.input?.prompts?.[0] ?? '';
    return {
      case_id: id,
      title: meta.title,
      source: 'mobilework-workbuddy-derived',
      module: 'basic-tools',
      driver: 'protocol',
      asset_root: 'protocol/fixtures',
      input: {
        prompts: [protocolAction({case_id:id,driver:'protocol',source:'mobilework-workbuddy-derived'},prompt)],
        files: materializedRelPaths,
      },
      expected: {
        business: meta.expected?.business ?? `按协议完成 ${meta.title}`,
        ...(detail.expected?.files ? { files: detail.expected.files } : {}),
        ...(detail.expected?.absent ? { absent: detail.expected.absent } : {}),
        ...(detail.expected?.unchanged ? { unchanged: detail.expected.unchanged } : {}),
        ...(detail.expected?.unavailable ? { unavailable: detail.expected.unavailable } : {}),
        ...(detail.expected?.calls ? { calls: detail.expected.calls } : {}),
      },
      trace: meta.trace ?? detail.trace ?? {},
      _inlineFiles: inlineFiles,
    };
  });

  // Clean output directory
  await rm(outRoot, { recursive: true, force: true });
  await mkdir(outRoot, { recursive: true });

  // 1. Copy mobilework/, pilot/ assets and workbuddy/ (with adapter.py & tasks)
  await cp(path.join(fullRoot, 'mobilework'), path.join(outRoot, 'mobilework'), { recursive: true });
  await cp(path.join(fullRoot, 'pilot'), path.join(outRoot, 'pilot'), { recursive: true });
  await cp(path.join(jointRoot, 'workbuddy'), path.join(outRoot, 'workbuddy'), { recursive: true });

  // 1b. Materialize guide.html alongside payment.html/refund.html/release.html for WB-WEB-01
  const webFixtureDir = path.join(outRoot, 'mobilework/09-ops-efficiency/inputs/扩展素材/web');
  await mkdir(webFixtureDir, { recursive: true });
  await writeFile(
    path.join(webFixtureDir, 'guide.html'),
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>MobileWork 测试手册</title></head>' +
    '<body><h1>MobileWork 局域测试手册</h1><p>文档编号：WEB-4237</p><p>运行约束：最大并发=4</p></body></html>\n',
    'utf8',
  );

  // 2. Materialize inline fixture files for protocol24
  for (const item of protocol24) {
    const inlineFiles = item._inlineFiles;
    delete item._inlineFiles;
    for (const [rel, content] of Object.entries(inlineFiles)) {
      const target = path.join(outRoot, 'protocol/fixtures', item.case_id, 'inputs', rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, String(content), 'utf8');
    }
  }

  // 3. Fix pilot asset_root if needed
  const normalizedConversations = conversations45.map(c => {
    if (c.source === 'mobilework-pilot') {
      return { ...c, asset_root: c.asset_root ?? 'pilot/' };
    }
    return c;
  });

  // 4. Assemble 88 dataset cases (+ 12 builtin = 100)
  const dataset88 = [
    ...specials10,
    ...normalizedConversations,
    ...protocol24,
    ...workbuddy9,
  ];
  const seen = new Set();
  for (const c of dataset88) {
    if (seen.has(c.case_id)) throw new Error(`Duplicate case_id ${c.case_id}`);
    seen.add(c.case_id);
  }
  if (dataset88.length !== 88) throw new Error(`Expected 88 dataset cases, got ${dataset88.length}`);

  // Verify every referenced file in dataset88 exists on disk
  let checkedAssets = 0;
  for (const c of dataset88) {
    if (c.source === 'workbuddy-official') continue;
    const assetRoot = path.join(outRoot, c.asset_root ?? 'mobilework/');
    for (const rel of c.input?.files ?? []) {
      const fullPath = path.join(assetRoot, rel);
      const st = await stat(fullPath).catch(() => null);
      if (!st?.isFile()) throw new Error(`Missing materialized asset for ${c.case_id}: ${fullPath}`);
      checkedAssets++;
    }
    const ref = c.expected?.reference ?? c.base_reference;
    if (ref) {
      const fullPath = path.join(assetRoot, ref);
      const st = await stat(fullPath).catch(() => null);
      if (!st?.isFile()) throw new Error(`Missing reference for ${c.case_id}: ${fullPath}`);
      checkedAssets++;
    }
  }

  const catalogText = dataset88.map(c => JSON.stringify(c)).join('\n') + '\n';
  await writeFile(path.join(outRoot, 'catalog.jsonl'), catalogText, 'utf8');

  // 5. Write 用例总览.md
  const byModule = new Map();
  for (const c of dataset88) {
    const key = `${c.module} (${c.driver})`;
    byModule.set(key, (byModule.get(key) ?? 0) + 1);
  }
  const all100=orderDesktopJobs([...BUILTIN_12_IDS.map(case_id=>({case_id,module:'builtin-reliability',driver:'scenario',title:'内置全栈可靠性/桌面链路专项'})),...dataset88]);
  const overviewLines = [
    '# MobileWork 全覆盖基线 v1.0（100 题）',
    '',
    '- 数据集内收录：88 题（`catalog.jsonl`）',
    '- 测试框架内置可靠性与桌面链路专项：12 题（`src/builtin-catalog.mjs`）',
    '- 合计：**100 题**（覆盖全格式文件、多轮会话、权限审批、技能交付、记忆隔离、长上下文压缩、12 类 Agent 基础工具、办公效率长链路、WorkBuddy 官方基准与桌面全栈可靠性）',
    '',
    '## 模块分布',
    '',
    '| 分类 | 题数 |',
    '|---|---:|',
    '| builtin-reliability-and-live (scenario) | 12 |',
    ...[...byModule.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `| ${k} | ${v} |`),
    '',
    '## 100 题完整清单',
    '',
    '| 序号 | 用例 ID | 模块 | 驱动 | 标题 |',
    '|---:|---|---|---|---|',
    ...all100.map((c, i) => `| ${i + 1} | ${c.case_id} | ${c.module} | ${c.driver} | ${c.title} |`),
    '',
  ];
  await writeFile(path.join(outRoot, '用例总览.md'), overviewLines.join('\n'), 'utf8');

  // 6. Write config.coverage-100.json in mobilework-dev-eval
  const all100Ids = all100.map(c => c.case_id);
  if (all100Ids.length !== 100 || new Set(all100Ids).size !== 100) {
    throw new Error(`Expected 100 unique IDs, got ${all100Ids.length}`);
  }
  const config100 = {
    clientRoot: '../../MobileWork/pubilc/client_pubilc/MW-V1.0.1',
    datasetRoot: '../test_data/MobileWork-全覆盖基线-v1.0-100题',
    outputDir: './runs',
    cdpUrl: 'http://127.0.0.1:9223',
    approvalAssist: true,
    questionMode: 'first',
    questionTimeoutSeconds: 60,
    connectTimeoutMs: 45000,
    loginTimeoutMs: 180000,
    caseIds: all100Ids,
    logFiles: [],
  };
  await writeFile(
    path.join(mwRoot, 'mobilework-dev-eval/config.coverage-100.json'),
    JSON.stringify(config100, null, 2) + '\n',
    'utf8',
  );

  // 7. Write catalog SHA256
  const catalogSha = createHash('sha256').update(Buffer.from(catalogText, 'utf8')).digest('hex');
  await writeFile(path.join(outRoot, 'SHA256SUMS.txt'), `${catalogSha}  catalog.jsonl\n`, 'utf8');

  console.log(JSON.stringify({
    outRoot,
    datasetCount: dataset88.length,
    builtinCount: BUILTIN_12_IDS.length,
    totalCount: all100Ids.length,
    checkedAssets,
    catalogSha,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
