import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const desktopListenAddresses = ['127.0.0.1', '[::1]', '0.0.0.0', '[::]'];

export function isElectronExecutable(exePath, platform = process.platform) {
  if (typeof exePath !== 'string' || !exePath.trim()) return false;
  const normalized = exePath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).toLowerCase();
  if (platform === 'win32') return base === 'electron.exe';
  if (platform === 'darwin') {
    return base === 'electron' || base === 'mobilework' ||
      /\/(electron|mobilework)[^/]*\.app\/contents\/macos\/[^/]+$/i.test(normalized);
  }
  return base === 'electron' || base === 'mobilework';
}

export function parseSwitchValue(commandLine, name) {
  if (typeof commandLine !== 'string' || !commandLine) return null;
  const key = ('--' + name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 1. Quoted value: "--flag=val with spaces" or --flag="val with spaces" or --flag "val with spaces"
  const quoted = new RegExp(`(?:^|\\s)(?:"${key}=([^"]+)"|${key}(?:=|\\s+)"([^"]+)")(?=\\s|$)`);
  const qMatch = quoted.exec(commandLine);
  if (qMatch) return qMatch[1] ?? qMatch[2] ?? null;
  // 2. Unquoted value (including macOS/Linux ps output where spaces in paths are unquoted):
  // capture up to the next " --" flag or end of line.
  const unquoted = new RegExp(`(?:^|\\s)${key}(?:=|\\s+)((?:(?!\\s--).)+?)(?=\\s--|$)`);
  const uMatch = unquoted.exec(commandLine);
  return uMatch ? uMatch[1].trim() : null;
}

export function parseWindowsTcpListenerPids(netstat, port, addresses = desktopListenAddresses) {
  const local = new Set(addresses.map(address => address + ':' + port));
  const owners = new Set();
  for (const line of String(netstat ?? '').split(/\r?\n/)) {
    const row = /^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s+\S(?:.*\S)?\s+(\d+)\s*$/i.exec(line);
    if (!row || !local.has(row[1])) continue;
    const pid = Number(row[2]);
    if (pid > 0 && pid <= 0xffffffff) owners.add(pid);
  }
  return [...owners];
}

export function parseLsofListenerPids(stdout) {
  const owners = new Set();
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const match = /^p(\d+)$/.exec(line.trim());
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 0) owners.add(pid);
  }
  return [...owners];
}

function ssListeners(stdout, port, addresses = desktopListenAddresses) {
  const sockets = [];
  const portText = ':' + port;
  const allowed = new Set(addresses.map(item => item.replace(/^\[|\]$/g, '')));
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.includes('LISTEN') && !line.includes('users:')) continue;
    const cols = line.trim().split(/\s+/);
    const local = cols.find(col => col.endsWith(portText));
    if (!local) continue;
    const host = local.slice(0, -portText.length).replace(/^\[|\]$/g, '');
    if (host !== '*' && !allowed.has(host)) continue;
    const holders = [];
    for (const match of line.matchAll(/\bpid=(\d+)(?:,fd=(\d+))?/g)) {
      const pid = Number(match[1]);
      if (Number.isSafeInteger(pid) && pid > 0) holders.push({pid,fd:match[2]});
    }
    sockets.push({holders,inode:line.match(/\bino:([1-9]\d*)\b/)?.[1]});
  }
  return sockets;
}

function listenerPids(sockets) {
  return [...new Set(sockets.flatMap(s=>s.holders.map(h=>h.pid)))];
}

export function parseSsListenerPids(stdout, port, addresses = desktopListenAddresses) {
  return listenerPids(ssListeners(stdout,port,addresses));
}

export function parsePosixPsRows(stdout) {
  const rows = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Expected columns: pid ppid command...
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) continue;
    rows.push({ pid, ppid, command: match[3] });
  }
  return rows;
}

export function parseLinuxProcStat(statText) {
  const text = String(statText ?? '').trim();
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 2).split(/\s+/);
  // fields[0]=state, fields[1]=ppid, fields[11]=utime, fields[12]=stime, fields[19]=starttime
  if (fields.length < 20) return null;
  const ppid = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const starttime = fields[19];
  if (!Number.isFinite(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { state: fields[0], ppid, utime, stime, starttime };
}

export async function windowsTcpListenerPids(port, signal, addresses = desktopListenAddresses, execFn = exec) {
  const binary = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
  const { stdout } = await execFn(binary, ['-ano'], { windowsHide: true, timeout: 2500, maxBuffer: 2 * 1024 * 1024, signal });
  return parseWindowsTcpListenerPids(stdout, port, addresses);
}

export async function posixTcpListenerPids(port, signal, options = {}) {
  const {platform=process.platform,addresses=desktopListenAddresses,execFn=exec,electronTree}=options;
  if (platform === 'linux') {
    let result;
    try {
      result = await execFn('ss', ['-H', electronTree?'-ltnpe':'-ltnp', 'sport', '=', ':' + port], { timeout: 2500, maxBuffer: 2 * 1024 * 1024, signal });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (result) {
      const sockets=ssListeners(result.stdout,port,addresses);
      const owners=listenerPids(sockets);
      if (!electronTree) return owners;
      if (sockets.some(s=>!s.holders.length)) throw Error('无法确认监听套接字所属进程');
      // Distinct LISTEN rows are distinct sockets, even for related PIDs.
      if (owners.length<2 || sockets.length!==1) return owners;
      return linuxElectronOwners(owners,signal,{...options,socket:sockets[0]});
    }
  }
  try {
    const { stdout } = await execFn('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-Fp'], { timeout: 2500, maxBuffer: 2 * 1024 * 1024, signal });
    return parseLsofListenerPids(stdout);
  } catch (error) {
    // lsof exits with code 1 when no matching sockets are found.
    if (error?.code === 1 && !String(error.stderr ?? '').trim()) return [];
    throw error;
  }
}

// Electron's Linux zygote/helpers and child sidecars (e.g. bun) can inherit
// the same CDP listening FD. Never pick the first PID: require a unique
// listening Electron main root and a verified /proc parent chain for every
// other listener. Keep ambiguous sets intact for callers.
function reachesMain(processes, child, mainPid) {
  const seen = new Set();
  while (child && !seen.has(child.pid)) {
    if (child.pid === mainPid) return true;
    if (!parseSwitchValue(child.command,'type')) return false;
    seen.add(child.pid);
    child = processes.get(child.ppid);
  }
  return false;
}

function ancestorsInTree(processes, pid) {
  const chain = [];
  const seen = new Set();
  let cur = processes.get(pid);
  while (cur && !seen.has(cur.pid)) {
    chain.push(cur.pid);
    seen.add(cur.pid);
    cur = processes.get(cur.ppid);
  }
  return chain;
}

export async function linuxElectronOwners(owners, signal, {
  execFn=exec, readlinkFn=readlink, readFileFn=readFile, socket,
}={}) {
  if (owners.length < 2) return owners;
  if (!socket?.inode || !owners.every(pid=>socket.holders.some(h=>h.pid===pid))) return owners;
  for (const {pid,fd} of socket.holders) {
    signal?.throwIfAborted();
    if (!fd) return owners;
    try {
      if (await readlinkFn('/proc/'+pid+'/fd/'+fd)!=='socket:['+socket.inode+']') return owners;
    } catch {
      signal?.throwIfAborted();
      return owners;
    }
  }
  const ps = await execFn('ps', ['-axww','-o','pid=,ppid=,command='], {timeout:3000,maxBuffer:8*1024*1024,signal});
  const tree = new Map(parsePosixPsRows(ps.stdout).map(row=>[row.pid,row]));
  if (!owners.every(pid=>tree.has(pid))) return owners;
  const ownerSet = new Set(owners);
  const chains = new Map(owners.map(pid=>[pid,ancestorsInTree(tree,pid)]));
  const roots = owners.filter(pid=>!chains.get(pid).slice(1).some(ancestor=>ownerSet.has(ancestor)));
  if (roots.length !== 1) return owners;
  const main = roots[0];
  if (parseSwitchValue(tree.get(main).command,'type')) return owners;
  const exe = await lookupProcessExecutable(main,signal,{platform:'linux',readlinkFn});
  if (!isElectronExecutable(exe,'linux')) return owners;
  const mainStat = parseLinuxProcStat(await readFileFn('/proc/'+main+'/stat','utf8'));
  if (!mainStat || mainStat.ppid !== tree.get(main).ppid) return owners;
  let mainStart;
  try { mainStart = BigInt(mainStat.starttime); } catch { return owners; }
  const proof = new Set([main]);
  const intermediate = new Set();
  for (const pid of owners) {
    if (pid === main) continue;
    const chain = chains.get(pid);
    const idx = chain.indexOf(main);
    if (idx < 0) return owners;
    for (let i = 0; i < idx; i++) {
      proof.add(chain[i]);
      if (i > 0) intermediate.add(chain[i]);
    }
  }
  for (const pid of proof) {
    if (pid === main) continue;
    signal?.throwIfAborted();
    const stat = parseLinuxProcStat(await readFileFn('/proc/'+pid+'/stat','utf8'));
    if (!stat || stat.ppid !== tree.get(pid).ppid) return owners;
    let pidStart;
    try { pidStart = BigInt(stat.starttime); } catch { return owners; }
    if (pidStart < mainStart) return owners;
    const pidExe = await lookupProcessExecutable(pid,signal,{platform:'linux',readlinkFn});
    if (!pidExe) return owners;
    const isElectronHelper = Boolean(parseSwitchValue(tree.get(pid).command,'type'));
    if (isElectronHelper || intermediate.has(pid)) {
      if (pidExe !== exe) return owners;
    } else if (isElectronExecutable(pidExe,'linux') && pidExe !== exe) {
      return owners;
    }
  }
  return [main];
}

export async function lookupTcpListenerPids(port, signal, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return windowsTcpListenerPids(port, signal, options.addresses, options.execFn);
  // A PID-only lsof result cannot prove shared socket ownership.
  return posixTcpListenerPids(port, signal, { ...options, platform });
}

export async function lookupProcessExecutable(pid, signal, { platform = process.platform, execFn = exec, readlinkFn = readlink } = {}) {
  if (platform === 'win32') {
    const command = [
      "$ErrorActionPreference='Stop'",
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
      '(Get-Process -Id ' + pid + ').Path',
    ].join('\n');
    const { stdout } = await execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, timeout: 8000, signal,
    });
    return stdout.trim() || null;
  }
  if (platform === 'linux') {
    try {
      return await readlinkFn('/proc/' + pid + '/exe');
    } catch {
      return null;
    }
  }
  // macOS: prefer lsof txt entry (exact binary path), fallback to ps comm
  try {
    const { stdout } = await execFn('lsof', ['-p', String(pid), '-a', '-d', 'txt', '-Fn'], { timeout: 4000, maxBuffer: 1024 * 1024, signal });
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
      if (line.startsWith('n/')) return line.slice(1).trim();
    }
  } catch { /* fallback to ps */ }
  try {
    const { stdout } = await execFn('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 3000, signal });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function lookupPosixProcessStartIdentity(pid, signal, { platform = process.platform, execFn = exec, readFileFn = readFile } = {}) {
  if (platform === 'linux') {
    const text = await readFileFn('/proc/' + pid + '/stat', 'utf8');
    const parsed = parseLinuxProcStat(text);
    return parsed?.starttime ?? null;
  }
  const { stdout } = await execFn('ps', ['-p', String(pid), '-o', 'lstart='], { timeout: 3000, signal });
  return stdout.trim() || null;
}

export async function lookupPosixDesktop(cdpUrl, signal, {
  platform = process.platform,
  execFn = exec,
  readFileFn = readFile,
  readlinkFn = readlink,
} = {}) {
  if (platform === 'win32' || !cdpUrl) return null;
  const port = Number(new URL(cdpUrl).port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const limit = AbortSignal.timeout(15000);
  const bounded = signal ? AbortSignal.any([signal, limit]) : limit;
  try {
    const listeners = () => lookupTcpListenerPids(port,bounded,{platform,execFn,readlinkFn,readFileFn,electronTree:true});
    const owners = await listeners();
    if (owners.length === 0) return null;
    if (owners.length !== 1) throw Error('调试端口对应多个监听进程');
    const owner = owners[0];
    const [exe, startId, psOut] = await Promise.all([
      lookupProcessExecutable(owner, bounded, { platform, execFn, readlinkFn }),
      lookupPosixProcessStartIdentity(owner, bounded, { platform, execFn, readFileFn }),
      execFn('ps', platform==='linux'?['-axww','-o','pid=,ppid=,command=']:['-axo', 'pid=,ppid=,command='], { timeout: 5000, maxBuffer: 4 * 1024 * 1024, signal: bounded }).then(r => r.stdout),
    ]);
    if (!exe || !startId || !isElectronExecutable(exe, platform)) {
      throw Error('调试端口未由可确认的 Electron 进程监听');
    }
    const rows = parsePosixPsRows(psOut);
    const main = rows.find(row => row.pid === owner);
    if (!main) throw Error('无法读取调试主进程命令行');
    if (platform==='linux' && parseSwitchValue(main.command,'type')) throw Error('调试端口未由可确认的 Electron 进程监听');
    const tree = new Map(rows.map(row=>[row.pid,row]));
    const candidates = rows.filter(row =>
      (row.ppid === owner || (platform==='linux' && reachesMain(tree,row,owner))) &&
      Boolean(parseSwitchValue(row.command, 'type')) &&
      (parseSwitchValue(row.command,'user-data-dir') || parseSwitchValue(row.command,'app-path')));
    const helpers=[];
    const verified=new Set([owner]);
    for (const candidate of candidates) {
      if (platform==='linux') {
        // A command-line --type alone cannot vouch for a user profile. Verify
        // every helper up to the owner, including non-listening zygotes.
        let row=candidate;
        while (row && !verified.has(row.pid)) {
          bounded.throwIfAborted();
          const binary=await lookupProcessExecutable(row.pid,bounded,{platform,readlinkFn});
          if (binary!==exe) break;
          let stat;
          try {
            stat=parseLinuxProcStat(await readFileFn('/proc/'+row.pid+'/stat','utf8'));
          } catch (error) {
            bounded.throwIfAborted();
            // A helper can exit after the exe check. Discard this unverified chain.
            if (error?.code==='ENOENT' || error?.code==='ESRCH') break;
            throw error;
          }
          if (!stat || stat.ppid!==row.ppid || BigInt(stat.starttime)<BigInt(startId)) break;
          row=tree.get(row.ppid);
        }
        if (!row || !verified.has(row.pid)) continue;
        verified.add(candidate.pid);
      }
      helpers.push(candidate);
    }
    const renderers = helpers.filter(row =>
      parseSwitchValue(row.command, 'type') === 'renderer' &&
      parseSwitchValue(row.command, 'remote-debugging-port') === String(port));
    const profiles = [...new Set([
      parseSwitchValue(main.command, 'user-data-dir'),
      ...renderers.map(child => parseSwitchValue(child.command, 'user-data-dir')),
      ...(platform==='linux' ? helpers.map(child => parseSwitchValue(child.command, 'user-data-dir')) : []),
    ].filter(Boolean))];
    const appPaths = [...new Set(renderers.map(child => parseSwitchValue(child.command, 'app-path')).filter(Boolean))];
    const [currentOwners, recheckStartId, recheckExe] = await Promise.all([
      listeners(),
      lookupPosixProcessStartIdentity(owner, bounded, { platform, execFn, readFileFn }),
      lookupProcessExecutable(owner, bounded, { platform, execFn, readlinkFn }),
    ]);
    if (currentOwners.length !== 1 || currentOwners[0] !== owner ||
        !recheckStartId || recheckStartId !== startId ||
        !recheckExe || recheckExe !== exe) {
      throw Error('读取运行目录期间调试进程已更换');
    }
    return { pid: owner, exe, profiles, appPaths, creationId: startId };
  } catch (error) {
    signal?.throwIfAborted();
    if (error.message && ['调试端口对应多个监听进程', '调试端口未由可确认的 Electron 进程监听',
      '无法读取调试主进程命令行', '读取运行目录期间调试进程已更换'].includes(error.message)) {
      throw error;
    }
    throw Object.assign(Error(limit.aborted || error.killed ? '读取调试进程信息超时' : '无法读取调试进程信息', { cause: error }), { transient: true });
  }
}
