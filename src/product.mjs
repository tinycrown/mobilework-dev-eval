import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isElectronExecutable,
  lookupPosixDesktop,
  parseWindowsTcpListenerPids,
  windowsTcpListenerPids,
} from './platform-process.mjs';

const exec = promisify(execFile);
export { parseWindowsTcpListenerPids, windowsTcpListenerPids };

async function lookupWindowsDesktop(cdpUrl,signal) {
  if (process.platform!=='win32' || !cdpUrl) return null;
  const port=Number(new URL(cdpUrl).port);
  if (!Number.isInteger(port) || port<1 || port>65535) return null;
  const script=String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
function Get-ListenerPids([int]$p) {
  @(Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -in '127.0.0.1','::1','0.0.0.0','::' } |
    Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 0 })
}
function Read-Switch([string]$line,[string]$name) {
  $key=[regex]::Escape('--'+$name)
  $match=[regex]::Match($line,'(?:^|\s)(?:"'+$key+'=(?<value>[^"]+)"|'+$key+'(?:=|\s+)(?:"(?<value>[^"]+)"|(?<value>[^\s"]+)))(?=\s|$)')
  if($match.Success){$match.Groups['value'].Value}
}
$owners=Get-ListenerPids ${port}
if($owners.Count -eq 0){ 'null'; return }
if($owners.Count -ne 1){ [pscustomobject]@{error='调试端口对应多个监听进程'} | ConvertTo-Json -Compress; return }
$owner=[int]$owners[0]
$processes=@(Get-CimInstance Win32_Process -Filter "ProcessId = $owner OR ParentProcessId = $owner")
$main=$processes | Where-Object ProcessId -eq $owner | Select-Object -First 1
if(!$main -or $main.Name -ne 'electron.exe' -or !$main.ExecutablePath -or !$main.CreationDate){
  [pscustomobject]@{error='调试端口未由可确认的 Electron 进程监听'} | ConvertTo-Json -Compress; return
}
$renderers=@($processes | Where-Object {
  $_.ParentProcessId -eq $owner -and $_.ExecutablePath -ieq $main.ExecutablePath -and
  (Read-Switch $_.CommandLine 'type') -eq 'renderer' -and
  (Read-Switch $_.CommandLine 'remote-debugging-port') -eq '${port}'
})
$profiles=@(Read-Switch $main.CommandLine 'user-data-dir'; foreach($child in $renderers){Read-Switch $child.CommandLine 'user-data-dir'})
$appPaths=@(foreach($child in $renderers){Read-Switch $child.CommandLine 'app-path'})
$ticks=$main.CreationDate.ToUniversalTime().Ticks.ToString()
$current=Get-ListenerPids ${port}
$recheck=Get-CimInstance Win32_Process -Filter "ProcessId = $owner"
if($current.Count -ne 1 -or [int]$current[0] -ne $owner -or !$recheck -or !$recheck.CreationDate -or $recheck.CreationDate.ToUniversalTime().Ticks.ToString() -ne $ticks){
  [pscustomobject]@{error='读取运行目录期间调试进程已更换'} | ConvertTo-Json -Compress; return
}
[pscustomobject]@{pid=$owner; exe=$main.ExecutablePath; profiles=$profiles; appPaths=$appPaths; creationTicks=$ticks} | ConvertTo-Json -Compress
`;
  const limit=AbortSignal.timeout(15000);
  const bounded=signal?AbortSignal.any([signal,limit]):limit;
  let instance;
  try {
    const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
      {windowsHide:true,timeout:15000,signal:bounded});
    instance=JSON.parse(stdout);
  } catch (error) {
    signal?.throwIfAborted();
    throw Object.assign(Error(limit.aborted || error.killed?'读取 Windows 调试进程信息超时':'无法读取 Windows 调试进程信息',{cause:error}),{transient:true});
  }
  if (!instance) return null;
  if (instance.error) throw Error(instance.error);
  return instance;
}

async function lookupDesktop(cdpUrl, signal) {
  if (process.platform === 'win32') return lookupWindowsDesktop(cdpUrl, signal);
  return lookupPosixDesktop(cdpUrl, signal);
}

async function resolveRuntimeProfile(config,lookup,signal,{platform=process.platform}={}) {
  const instance=await lookup(config.cdpUrl,signal);
  if (!instance) return null;
  const root=await realpath(config.clientRoot);
  const exe=await realpath(instance.exe);
  const relative=path.relative(root,exe);
  if (!Number.isInteger(instance.pid) || instance.pid<=0 || !relative || path.isAbsolute(relative) ||
      relative.split(path.sep)[0]==='..' || !isElectronExecutable(exe, platform)) {
    throw Error('调试端口的 Electron 进程与被测工作树不一致');
  }
  const appRoot=await realpath(path.join(root,'apps','desktop','electron'));
  for (const appPath of instance.appPaths??[]) {
    if (!path.isAbsolute(appPath) || path.relative(appRoot,await realpath(appPath))!=='') {
      throw Error('调试窗口的应用目录与被测工作树不一致');
    }
  }
  const users=[];
  for (const profile of instance.profiles??[]) {
    if (!path.isAbsolute(profile)) throw Error('调试进程的 Electron 用户目录不是绝对路径');
    const resolved=await realpath(profile);
    if (!users.some(item=>path.relative(item,resolved)==='')) users.push(resolved);
  }
  if (users.length!==1) {
    throw Error('无法唯一确认当前调试进程的 Electron 用户目录');
  }
  const configured=config.electronUserData?await realpath(config.electronUserData):null;
  const userDataDir=users[0];
  if (configured && path.relative(userDataDir,configured)!=='') {
    throw Error('配置的 Electron 用户目录与当前调试进程不一致');
  }
  const creationId = instance.creationTicks ?? instance.creationId ?? null;
  return {pid:instance.pid, userDataDir, ...(creationId ? {creationId} : {})};
}

export const resolveBoundDesktop=(config,signal)=>resolveRuntimeProfile(config,lookupDesktop,signal);

// Only a live listener can establish the binding. Paths derived for an offline
// plan and a matching version string are not evidence of a running instance.
export function requireDesktopRuntime(product) {
  const runtime=product?.desktopRuntime;
  if (product?.runtimeBindingError || !Number.isSafeInteger(runtime?.pid) || runtime.pid<=0 ||
      !runtime.creationId || !runtime.userDataDir || !path.isAbsolute(runtime.userDataDir)) {
    throw Object.assign(Error('无法绑定被测客户端：'+(product?.runtimeBindingError ??
      '请确认已启动目标 dev 客户端，并核对调试端口和用户目录。')), {
      code:'DESKTOP_RUNTIME_UNBOUND',blocked:true,
    });
  }
  return runtime;
}

export async function verifyDesktopRuntime(config,product,signal,resolve=resolveBoundDesktop) {
  const expected=requireDesktopRuntime(product);
  try {
    const current=await resolve(config,signal);
    if (current?.pid===expected.pid && current.creationId===expected.creationId &&
        current.userDataDir===expected.userDataDir) return;
    throw Error('监听进程或用户目录已变化');
  } catch (cause) {
    signal?.throwIfAborted();
    throw Object.assign(Error('无法确认原桌面实例：'+cause.message,{cause}),{
      code:'DESKTOP_TARGET_CHANGED',blocked:true,
    });
  }
}

export async function inspectProduct(config,{live=true,signal,lookupDesktop:lookup=lookupDesktop,platform=process.platform}={}) {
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
  if (meta.commit) {
    try {
      const {stdout:diff} = await exec('git',['-C',root,'diff','--no-ext-diff','--no-textconv','--binary','HEAD','--'],
        { encoding:'buffer', maxBuffer:16*1024*1024, timeout:8000, windowsHide:true });
      meta.trackedDiffSha256=createHash('sha256').update(diff).digest('hex');
      meta.trackedChanges=diff.length>0;
    } catch { meta.warnings.push('被测工作树的跟踪文件修改指纹不可用'); }
  }
  try {
    const mod = async file => import(pathToFileURL(path.join(root,file)).href);
    const {default:identity} = await mod('apps/desktop/electron/app-identity.cjs');
    const {resolveElectronUserDataDir} = await mod('packages/mobilework-paths/index.mjs');
    const {createDesktopPathContext} = await mod('apps/desktop/electron/desktop-path-context.mjs');
    const {dataDirName} = identity.resolveAppIdentity({dev:true});
    const runtime=live?await resolveRuntimeProfile(config,lookup,signal,{platform}):null;
    const userData=runtime?.userDataDir || config.electronUserData ||
      resolveElectronUserDataDir(process.env,{dev:true,homeDir:homedir(),dirName:dataDirName});
    const paths = createDesktopPathContext({systemHomeDir:homedir(), userDataDir:userData, dataDirName, dev:true});
    if (runtime) meta.desktopRuntime=runtime;
    meta.modelProxyPortFile=paths.runtime.modelProxyPortPath;
    meta.traceFiles = [paths.runtime.modelTraceRegistryPath,paths.runtime.engineTraceRegistryPath].filter(Boolean);
  } catch (error) {
    signal?.throwIfAborted();
    meta.runtimeBindingError=error.message;
    if (error.transient) meta.runtimeBindingTransient=true;
    meta.warnings.push('未能确认产品运行目录：'+error.message);
  }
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
