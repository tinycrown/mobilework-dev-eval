import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, projectRoot } from '../src/config.mjs';

const file = path.join(projectRoot, 'config.joint-22.json');

test('联合基线按原顺序运行基础 13 题和 WorkBuddy 9 题，保留 MOD-07 并排除记忆专项', async () => {
  const { caseIds } = await loadConfig(file);
  assert.equal(caseIds.length, 22);
  assert.deepEqual(caseIds.slice(0, 13), [
    'SES-02', 'BND-SES-03', 'INT-04', 'FIL-21', 'OPS-C09', 'BND-OPS-02', 'INT-05',
    'INT-01', 'INT-02', 'INT-03', 'OPS-C03', 'MOD-07', 'OPS-C20',
  ]);
  assert.ok(caseIds.slice(13).every(id => id.startsWith('WB-OFFICE-')));
  assert.equal(caseIds.some(id => id.startsWith('MEM-')), false);
});

test('联合配置沿用本地客户端目录或 Linux 包的固定路径，数据和输出目录相对配置解析', async () => {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const config = await loadConfig(file);
  for (const key of ['datasetRoot', 'outputDir']) {
    assert.equal(path.win32.isAbsolute(raw[key]), false);
    assert.equal(config[key], path.resolve(path.dirname(file), raw[key]));
  }
  assert.equal(config.clientRoot, path.resolve(path.dirname(file),raw.clientRoot));
  for (const name of ['config.json','config.coverage-100.json']) {
    const other=await loadConfig(path.join(projectRoot,name));
    assert.equal(other.clientRoot,config.clientRoot);
  }
  if (path.posix.isAbsolute(raw.clientRoot)) assert.equal(raw.clientRoot,'/home/huawei/Desktop/mw/client');
  assert.equal(path.basename(config.datasetRoot), 'MobileWork-联合基线-v1.0-24题');
  assert.equal(config.electronUserData, undefined);
  assert.equal(config.approvalAssist, true);
  assert.equal(config.questionMode, 'first');
  assert.equal(config.questionTimeoutSeconds, 60);
});

test('本地联合基线的原始目录与 22 题清单一致，WorkBuddy 评分适配器存在', async t => {
  const { datasetRoot, caseIds } = await loadConfig(file);
  try {
    await stat(datasetRoot);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('未安装联合基线数据集');
    throw error;
  }
  const raw = await readFile(path.join(datasetRoot, 'catalog.jsonl'), 'utf8');
  const cases = raw.trim().split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  const basic = cases.filter(c => c.group === 'mobilework-basic-15');
  const workbuddy = cases.filter(c => c.group === 'workbuddy-office-9');
  assert.equal(basic.length, 15);
  assert.equal(workbuddy.length, 9);
  assert.ok(workbuddy.every(c => c.source === 'workbuddy-official' && c.driver === 'workbuddy'));
  assert.deepEqual([...basic, ...workbuddy].map(c => c.case_id).filter(id => !['MEM-01', 'MEM-03'].includes(id)), caseIds);
  assert.ok((await stat(path.join(datasetRoot, 'workbuddy', 'adapter.py'))).isFile());
});
