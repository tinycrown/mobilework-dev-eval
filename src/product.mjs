import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const exec = promisify(execFile);
export async function inspectProduct(config) {
  const root = config.clientRoot;
  const meta = { checkout: root, traceFiles: [], warnings: [] };
  try {
    const constants = JSON.parse(await readFile(path.join(root,'constants.json'),'utf8'));
    meta.version = constants.productVersion;
    const names = JSON.parse(await readFile(path.join(root,'vendor/mobile-coder-runtime/package.json'),'utf8'));
    meta.engine = names.dependencies?.['@mobile-coder/engine'] ?? null;
  } catch (error) { meta.warnings.push('产品版本信息不可用：' + error.message); }
  try { meta.commit = (await exec('git',['-C',root,'rev-parse','HEAD'],{ timeout:3000,windowsHide:true })).stdout.trim(); }
  catch { meta.commit = null; }
  try {
    const mod = async file => import(pathToFileURL(path.join(root,file)).href);
    const {default:identity} = await mod('apps/desktop/electron/app-identity.cjs');
    const {resolveElectronUserDataDir} = await mod('packages/mobilework-paths/index.mjs');
    const {createDesktopPathContext} = await mod('apps/desktop/electron/desktop-path-context.mjs');
    const {dataDirName} = identity.resolveAppIdentity({dev:true});
    const userData = config.electronUserData || resolveElectronUserDataDir(process.env,{dev:true,homeDir:homedir(),dirName:dataDirName});
    const paths = createDesktopPathContext({systemHomeDir:homedir(), userDataDir:userData, dataDirName, dev:true});
    meta.traceFiles = [paths.runtime.modelTraceRegistryPath,paths.runtime.engineTraceRegistryPath].filter(Boolean);
  } catch (error) { meta.warnings.push('未能推导产品遥测文件，可用 logFiles 指定：' + error.message); }
  return meta;
}
export async function catalogHash(root) {
  return createHash('sha256').update(await readFile(path.join(root,'catalog.jsonl'))).digest('hex');
}

export function compareBuild(local, reported = {}) {
  const result = {};
  if (reported.productVersion && local.version) result.versionMatches = reported.productVersion === local.version;
  if (/^[a-f\d]{7,40}$/i.test(reported.gitSha ?? '') && local.commit) {
    result.commitMatches = local.commit.toLowerCase().startsWith(reported.gitSha.toLowerCase());
  }
  return result;
}
