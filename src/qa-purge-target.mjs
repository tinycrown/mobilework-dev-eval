import path from 'node:path';
import {lstat, readdir} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {lookupTcpListenerPids} from './platform-process.mjs';
import {inspectProduct} from './product.mjs';

const exec = promisify(execFile);
export async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// Derive the same dev data root as the desktop. Never guess the active account
// from modification times, and never fall back to a production profile.
export async function resolvePurgeTarget(config, explicit) {
  let server = explicit && path.resolve(explicit);
  if (!server) {
    const product = await inspectProduct(config, {live:false});
    if (!product.modelProxyPortFile) throw Error('无法定位开发环境。请指定 --server-config <账号的 config/server.json>');
    const root = path.dirname(product.modelProxyPortFile);
    const users = path.join(root,'users');
    const files = [];
    if (await info(users)) {
      for (const entry of await readdir(users,{withFileTypes:true})) {
        if (!entry.isDirectory()) continue;
        const file = path.join(users,entry.name,'config','server.json');
        if (await info(file)) files.push(file);
      }
    }
    if (files.length !== 1) throw Error('在 '+users+' 找到 '+files.length+' 份账号配置，请用 --server-config 指定目标文件。');
    server=files[0];
  }
  if (path.basename(server)!=='server.json' || path.basename(path.dirname(server))!=='config') {
    throw Error('目标必须是客户端账号的 config/server.json');
  }
  const accountDir=path.dirname(path.dirname(server));
  const users=path.dirname(accountDir);
  if (path.basename(users)!=='users') throw Error('账号目录应为 users/<账号>/config/server.json');
  const root=path.dirname(users);
  const ledger=path.join(root,'workdir-ownership.json');
  const override=process.env.MOBILEWORK_WORKDIR_OWNERSHIP_PATH;
  if (override && path.relative(ledger,path.resolve(override))) throw Error('工作目录属主账本指向其他位置，停止清理');
  return {server,ledger,account:path.basename(accountDir),root};
}

// A live embedded server would overwrite an offline edit with its in-memory
// registry. Also check Electron processes when the debug port is disabled.
export async function requireOffline(config,target) {
  const port=Number(new URL(config.cdpUrl).port);
  const fail=()=>{throw Error('检测到客户端或调试端口仍在运行，请退出测试客户端后再执行 --purge');};
  if ((await lookupTcpListenerPids(port)).length) fail();
  const profile=target.root.split(path.sep+'mobilework-dev-data'+path.sep)[0];
  if (profile!==target.root && await info(path.join(profile,'SingletonLock'))) fail();
  const win=process.platform==='win32';
  const options={windowsHide:true,timeout:10000,maxBuffer:8*1024*1024};
  const {stdout}=win
    ? await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter \"Name='electron.exe' OR Name='MobileWork.exe'\" | ForEach-Object { $_.ExecutablePath + ' ' + $_.CommandLine }"],options)
    : await exec('ps',['-axww','-o','args='],options);
  const normalize=s=>s.replaceAll('\\','/').toLowerCase();
  const paths=[config.clientRoot,config.electronUserData,profile].filter(Boolean).map(normalize);
  for (const line of stdout.split(/\r?\n/)) {
    const cmd=normalize(line);
    if ((win || /(?:^|\/)(?:electron|mobilework)(?:\s|$)/.test(cmd) || cmd.includes('--type=renderer')) &&
        paths.some(p=>cmd.includes(p))) fail();
  }
}
