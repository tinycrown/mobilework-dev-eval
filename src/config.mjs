import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = fileURLToPath(new URL('../', import.meta.url));

export async function loadConfig(file = path.join(projectRoot, 'config.json'), overrides = {}) {
  const configFile = path.resolve(file);
  const root = path.dirname(configFile);
  const json = JSON.parse((await readFile(configFile, 'utf8')).replace(/^\uFEFF/, ''));
  const config = { questionMode:'first', questionTimeoutSeconds:60, perf:false, perfIntervalMs:5000, perfCooldownSeconds:[], cleanWorkspaceEvery:2, ...json, ...overrides };
  if (config.desktopModel!==undefined && (typeof config.desktopModel!=='string'||!config.desktopModel.trim()||config.desktopModel!==config.desktopModel.trim()||/[\r\n]/.test(config.desktopModel))) throw Error('desktopModel 请使用模型菜单完整名称');
  if (!['first','manual'].includes(config.questionMode)) throw Error('questionMode 仅支持 first 或 manual');
  if (!Number.isSafeInteger(config.questionTimeoutSeconds) || config.questionTimeoutSeconds<1 ||
      config.questionTimeoutSeconds*1000>2147483647) throw Error('questionTimeoutSeconds 应为有效的正整数秒数');
  if (config.approvalAssist!==undefined && typeof config.approvalAssist!=='boolean') throw Error('approvalAssist 应为布尔值');
  if (typeof config.perf!=='boolean') throw Error('perf 应为布尔值');
  if (config.workerPerf !== undefined && typeof config.workerPerf!=='boolean') throw Error('workerPerf 应为布尔值');
  if (config.workerKernel !== undefined && typeof config.workerKernel!=='boolean') throw Error('workerKernel 应为布尔值');
  if (config.workerKernel) config.workerPerf=true;
  if (config.captureFirstSend !== undefined && typeof config.captureFirstSend!=='boolean') throw Error('captureFirstSend 应为布尔值');
  if (config.cleanWorkspaces !== undefined && typeof config.cleanWorkspaces!=='boolean') throw Error('cleanWorkspaces 应为布尔值');
  if (config.cleanupNetlog !== undefined && typeof config.cleanupNetlog!=='boolean') throw Error('cleanupNetlog 应为布尔值');
  if (!Number.isSafeInteger(config.cleanWorkspaceEvery) || config.cleanWorkspaceEvery < 0 || config.cleanWorkspaceEvery > 1000) {
    throw Error('cleanWorkspaceEvery 应为 0 到 1000 之间的整数（0 表示关闭周期清理）');
  }
  if (!Number.isSafeInteger(config.perfIntervalMs) || config.perfIntervalMs<250 || config.perfIntervalMs>60000) {
    throw Error('perfIntervalMs 应为 250 到 60000 之间的正整数毫秒数');
  }
  if (!Array.isArray(config.perfCooldownSeconds) ||
      config.perfCooldownSeconds.some(v => !Number.isSafeInteger(v) || v < 0 || v > 3600)) {
    throw Error('perfCooldownSeconds 应为 0 到 3600 之间的整数秒数组');
  }
  for (const key of ['clientRoot', 'datasetRoot', 'outputDir']) {
    if (typeof config[key] !== 'string' || !config[key].trim()) throw Error('配置缺少目录 ' + key);
    config[key] = path.resolve(root, config[key]);
  }
  const endpoint = new URL(config.cdpUrl);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || !endpoint.port) {
    throw Error('cdpUrl 需要使用带端口的本机 HTTP 地址');
  }
  config.cdpUrl = endpoint.origin;
  for (const key of ['connectTimeoutMs','loginTimeoutMs']) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > 2147483647) throw Error('等待时间无效 ' + key);
  }
  if (!Array.isArray(config.caseIds) || !config.caseIds.length || config.caseIds.some(x => typeof x !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(x)) || new Set(config.caseIds).size !== config.caseIds.length) {
    throw Error('caseIds 应为不重复的用例 ID 列表');
  }
  if (!Array.isArray(config.logFiles) || config.logFiles.some(item => typeof item !== 'string' || !item.trim())) throw Error('logFiles 应为 NDJSON 文件路径数组');
  config.logFiles = config.logFiles.map(item => path.resolve(root, item));
  if (config.networkServerLog != null) {
    if (typeof config.networkServerLog !== 'string' || !config.networkServerLog.trim()) throw Error('networkServerLog 应为本地服务计时文件路径');
    config.networkServerLog=path.resolve(root,config.networkServerLog);
  }
  if (config.electronUserData !== undefined) {
    if (typeof config.electronUserData !== 'string' || !config.electronUserData.trim()) throw Error('electronUserData 应为目录路径');
    config.electronUserData = path.resolve(root, config.electronUserData);
  }
  return config;
}
