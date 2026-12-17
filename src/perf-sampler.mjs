import { execFile, spawn } from 'node:child_process';
import { appendFile, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isElectronExecutable, parseLinuxProcStat, parseSwitchValue } from './platform-process.mjs';

const exec = promisify(execFile);

export const PLATFORM_RESOURCE_SEMANTICS = {
  win32: {
    resident: 'WorkingSet64',
    private: 'PrivateMemorySize64',
    cpu: 'TotalProcessorTime',
    handles: 'HandleCount',
    pss: null,
  },
  darwin: {
    resident: 'RSS',
    private: null,
    cpu: 'ps_cpu_time',
    handles: 'fd_count_boundary_only',
    pss: null,
  },
  linux: {
    resident: 'VmRSS',
    private: 'RssAnon',
    cpu: 'proc_stat_ticks',
    handles: 'fd_count',
    pss: 'smaps_rollup_pss_optional',
  },
};

export function classifyProcessRole({ pid, rootPid, name = '', command = '' }) {
  if (pid === rootPid) return 'electron-main';
  const lowerName = String(name).toLowerCase();
  const lowerCmd = String(command).toLowerCase();
  const electronType = parseSwitchValue(command, 'type');
  if (electronType === 'renderer') return 'electron-renderer';
  if (electronType === 'gpu-process') return 'electron-gpu';
  if (electronType === 'utility' || electronType === 'zygote' || electronType === 'crashpad-handler') return 'electron-utility';
  if (lowerCmd.includes('mobilework-server') || lowerCmd.includes('openwork-server') || lowerCmd.includes('apps/server') || lowerCmd.includes('apps\\server')) {
    return 'workspace-server';
  }
  if (lowerName.includes('opencode') || lowerName.includes('mobile-coder') ||
      lowerCmd.includes('opencode') || lowerCmd.includes('mobile-coder')) {
    return 'coder-engine';
  }
  if (/(^|[/\\])(python|python3|py|node|bun|bash|sh|zsh|cmd|powershell|pwsh|git)(\.exe)?$/i.test(lowerName) ||
      /\b(python3?|node|bun|bash|cmd\.exe|powershell\.exe)\b/i.test(lowerCmd)) {
    return 'tool-subprocess';
  }
  if (lowerName.includes('electron') || lowerName.includes('mobilework')) return 'electron-utility';
  return 'other';
}

export function parsePosixCpuTimeSeconds(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  // Formats: [[dd-]hh:]mm:ss(.ff)
  let days = 0;
  let rest = value;
  const dash = rest.indexOf('-');
  if (dash >= 0) {
    days = Number(rest.slice(0, dash));
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(':').map(Number);
  if (!Number.isFinite(days) || parts.some(n => !Number.isFinite(n))) return null;
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

export function parseMacPsTree(stdout) {
  const rows = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // pid ppid rss(KB) time [lstart] command. Accept older captured rows without lstart.
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKb = Number(match[3]);
    const cpuSec = parsePosixCpuTimeSeconds(match[4]);
    const start = /^(\S+\s+\S+\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(match[5]);
    const command = start?.[2] ?? match[5];
    const name = path.posix.basename(command.split(/\s+--/)[0] || '');
    rows.push({
      pid,
      ppid,
      name,
      command,
      residentBytes: Number.isFinite(rssKb) ? rssKb * 1024 : null,
      privateBytes: null,
      cpuSeconds: cpuSec,
      handleCount: null,
      creationId: start?.[1] ?? null,
    });
  }
  return rows;
}

export function parseLinuxProcStatus(text) {
  let vmRssKb = null;
  let rssAnonKb = null;
  let name = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('Name:')) name = line.slice(5).trim();
    else if (line.startsWith('VmRSS:')) {
      const m = /(\d+)\s+kB/i.exec(line);
      if (m) vmRssKb = Number(m[1]);
    } else if (line.startsWith('RssAnon:')) {
      const m = /(\d+)\s+kB/i.exec(line);
      if (m) rssAnonKb = Number(m[1]);
    }
  }
  return {
    name,
    residentBytes: vmRssKb !== null ? vmRssKb * 1024 : null,
    privateBytes: rssAnonKb !== null ? rssAnonKb * 1024 : null,
  };
}

export function filterProcessSubtree(allRows, rootPids) {
  const roots = new Set(rootPids.filter(pid => Number.isInteger(pid) && pid > 0));
  if (!roots.size) return [];
  const childrenByParent = new Map();
  const byPid = new Map();
  for (const row of allRows) {
    byPid.set(row.pid, row);
    if (!childrenByParent.has(row.ppid)) childrenByParent.set(row.ppid, []);
    childrenByParent.get(row.ppid).push(row.pid);
  }
  const visited = new Set();
  const queue = [...roots].filter(pid => byPid.has(pid));
  for (const pid of queue) visited.add(pid);
  while (queue.length) {
    const current = queue.shift();
    for (const child of childrenByParent.get(current) ?? []) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  return [...visited].map(pid => byPid.get(pid));
}

export function createWindowsPersistentSampler({
  spawnFn = spawn, command = 'powershell.exe', startupTimeoutMs = 15_000, retryDelayMs = 1_000,
} = {}) {
  const psScript = String.raw`
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $line = $line.Trim()
  if ($line -eq 'EXIT') { break }
  if (-not $line) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $roots = @($req.roots | ForEach-Object { [int]$_ })
    if ($roots.Count -eq 0) { '{"ok":true,"processes":[]}'; continue }
    # Snapshot short-lived test tools before the more expensive tree enumeration.
    $early = @{}
    foreach ($r in $req.isolated) {
      $g = Get-Process -Id ([int]$r) -ErrorAction SilentlyContinue
      if ($g) {
        $early[[int]$r] = [pscustomobject]@{
          pid = [int]$r; ppid = 0; name = $g.ProcessName; command = ''
          creationId = $g.StartTime.ToUniversalTime().Ticks.ToString()
          residentBytes = [int64]$g.WorkingSet64; privateBytes = [int64]$g.PrivateMemorySize64
          handleCount = [int]$g.HandleCount; cpuSeconds = $g.TotalProcessorTime.TotalSeconds
        }
      }
    }
    $cim = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate,HandleCount -ErrorAction Stop)
    $byParent = @{}
    $byPid = @{}
    foreach ($p in $cim) {
      $pidInt = [int]$p.ProcessId
      $ppidInt = [int]$p.ParentProcessId
      $byPid[$pidInt] = $p
      if (-not $byParent.ContainsKey($ppidInt)) { $byParent[$ppidInt] = New-Object System.Collections.Generic.List[int] }
      $byParent[$ppidInt].Add($pidInt)
    }
    $visited = New-Object System.Collections.Generic.HashSet[int]
    $q = New-Object System.Collections.Generic.Queue[int]
    foreach ($r in $roots) {
      if ($byPid.ContainsKey($r) -and $visited.Add($r)) { $q.Enqueue($r) }
    }
    while ($q.Count -gt 0) {
      $cur = $q.Dequeue()
      if ($byParent.ContainsKey($cur)) {
        foreach ($ch in $byParent[$cur]) {
          if ($visited.Add($ch)) { $q.Enqueue($ch) }
        }
      }
    }
    $gpMap = @{}
    if ($visited.Count -gt 0) {
      foreach ($gp in @(Get-Process -Id @($visited) -ErrorAction SilentlyContinue)) {
        $gpMap[[int]$gp.Id] = $gp
      }
    }
    $out = @($early.Values)
    foreach ($pidInt in $visited) {
      if ($early.ContainsKey($pidInt)) { continue }
      $c = $byPid[$pidInt]
      $g = $gpMap[$pidInt]
      $ticks = $null
      if ($c.CreationDate) { $ticks = $c.CreationDate.ToUniversalTime().Ticks.ToString() }
      $cpu = $null
      if ($g -and $g.TotalProcessorTime) { $cpu = [math]::Round($g.TotalProcessorTime.TotalSeconds, 4) }
      $out += [pscustomobject]@{
        pid = $pidInt
        ppid = [int]$c.ParentProcessId
        name = $c.Name
        command = $c.CommandLine
        creationId = $ticks
        residentBytes = if ($g) { [int64]$g.WorkingSet64 } else { $null }
        privateBytes = if ($g) { [int64]$g.PrivateMemorySize64 } else { $null }
        handleCount = if ($g) { [int]$g.HandleCount } elseif ($c.HandleCount -ne $null) { [int]$c.HandleCount } else { $null }
        cpuSeconds = $cpu
      }
    }
    ([pscustomobject]@{ ok = $true; processes = $out } | ConvertTo-Json -Compress -Depth 4)
  } catch {
    ([pscustomobject]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)
  }
}
`;

  let worker = null;
  let starts = 0;
  let closed = false;
  let failures = 0;
  let tryAfter = 0;

  function stop(current, error) {
    // Events from a retired worker must never clear its replacement's query.
    if (current !== worker) return;
    worker = null;
    if (error && !closed) {
      tryAfter = Date.now() + Math.min(15_000, retryDelayMs * 2 ** Math.min(failures++, 4));
    }
    if (current.pending) {
      clearTimeout(current.pending.timer);
      current.pending.reject(error ?? Error('Windows 采样器已关闭'));
      current.pending = null;
    }
    current.reader?.close();
    try { current.child?.stdin?.destroy(); } catch { /* best effort */ }
    try { current.child?.kill(); } catch { /* already exited */ }
  }

  function ensureStarted() {
    if (closed) throw Error('采样器已关闭');
    if (worker) return worker;
    if (Date.now() < tryAfter) throw Object.assign(Error('等待 Windows 采样器重启'), { code: 'SAMPLER_BACKOFF' });
    const current = worker = { ready: false, pending: null };
    const failed = error => stop(current, Error(
      (current.ready ? 'Windows 采样进程通信失败：' : 'Windows 采样进程启动失败：') + error.message, { cause: error }));
    try {
      starts += 1;
      const child = current.child = spawnFn(command, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      child.on('error', failed);
      child.stdin.on('error', failed);
      child.stdout.on('error', failed);
      child.once('exit', () => stop(current, Error('Windows 采样进程异常退出')));
      const reader = current.reader = readline.createInterface({ input: child.stdout });
      reader.on('error', failed);
      reader.on('line', line => {
        if (worker !== current || !current.pending) return;
        const pending = current.pending;
        clearTimeout(pending.timer);
        current.pending = null;
        try {
          const payload = JSON.parse(line);
          if (!payload?.ok || !Array.isArray(payload.processes)) throw Error(payload?.error || 'Windows 采样失败');
          current.ready = true;
          failures = 0;
          pending.resolve(payload.processes);
        } catch (error) {
          pending.reject(error);
        }
      });
      return current;
    } catch (error) {
      failed(error);
      throw error;
    }
  }

  return {
    get restarts() { return Math.max(0, starts - 1); },
    start: ensureStarted,
    async query(roots, { timeoutMs = 2500, isolated = [] } = {}) {
      if (!roots.length) return [];
      const current = ensureStarted();
      if (current.pending) throw Error('Windows 进程采样仍在进行中');
      // The first CIM invocation imports modules. Its budget is independent of the warm polling deadline.
      const budget = current.ready ? timeoutMs : Math.max(startupTimeoutMs, timeoutMs);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          stop(current, Error(current.ready ? 'Windows 进程采样超时' : 'Windows 采样进程首次查询超时'));
        }, budget);
        current.pending = { timer, resolve, reject };
        try {
          current.child.stdin.write(JSON.stringify({ roots, isolated }) + '\n', error => {
            if (error) stop(current, error);
          });
        } catch (error) {
          stop(current, error);
        }
      });
    },
    close() {
      closed = true;
      if (worker) stop(worker);
    },
  };
}

async function collectLinuxSubtree(roots, { clockTicksPerSec = 100 } = {}) {
  if (!roots.length) return [];
  const entries = await readdir('/proc').catch(() => []);
  const allRows = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const statText = await readFile('/proc/' + entry + '/stat', 'utf8').catch(() => null);
    if (!statText) continue;
    const parsed = parseLinuxProcStat(statText);
    if (!parsed) continue;
    allRows.push({ pid, ppid: parsed.ppid, parsed });
  }
  const subtree = filterProcessSubtree(allRows, roots);
  const detailed = [];
  for (const item of subtree) {
    const base = '/proc/' + item.pid;
    const [statusText, cmdBuf, fds] = await Promise.all([
      readFile(base + '/status', 'utf8').catch(() => ''),
      readFile(base + '/cmdline').catch(() => Buffer.alloc(0)),
      readdir(base + '/fd').catch(() => null),
    ]);
    const status = parseLinuxProcStatus(statusText);
    const command = cmdBuf.toString('utf8').replace(/\0+/g, ' ').trim();
    detailed.push({
      pid: item.pid,
      ppid: item.ppid,
      name: status.name || '',
      command,
      creationId: item.parsed.starttime,
      residentBytes: status.residentBytes,
      privateBytes: status.privateBytes,
      handleCount: Array.isArray(fds) ? fds.length : null,
      cpuSeconds: Number(((item.parsed.utime + item.parsed.stime) / clockTicksPerSec).toFixed(4)),
    });
  }
  return detailed;
}

async function collectMacSubtree(roots, { boundary = false, timeoutMs = 2500, execFn = exec } = {}) {
  if (!roots.length) return [];
  const { stdout } = await execFn('ps', ['-axww', '-o', 'pid=,ppid=,rss=,time=,lstart=,command='], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  const subtree = filterProcessSubtree(parseMacPsTree(stdout), roots);
  if (boundary && subtree.length) {
    const pidArg = subtree.map(p => p.pid).join(',');
    try {
      const { stdout: lsofOut } = await execFn('lsof', ['-nP', '-p', pidArg, '-Fp', '-Ff'], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      const fdCounts = new Map();
      let currentPid = null;
      for (const line of String(lsofOut ?? '').split(/\r?\n/)) {
        if (line.startsWith('p')) currentPid = Number(line.slice(1));
        else if (line.startsWith('f') && currentPid) fdCounts.set(currentPid, (fdCounts.get(currentPid) ?? 0) + 1);
      }
      for (const proc of subtree) {
        if (fdCounts.has(proc.pid)) proc.handleCount = fdCounts.get(proc.pid);
      }
    } catch { /* boundary FD count is optional */ }
  }
  return subtree;
}

export function normalizeCdpMetrics(metricsList) {
  const map = new Map();
  for (const item of metricsList ?? []) {
    if (item && typeof item.name === 'string' && typeof item.value === 'number' && Number.isFinite(item.value)) {
      map.set(item.name, item.value);
    }
  }
  return {
    jsHeapUsedBytes: map.get('JSHeapUsedSize') ?? null,
    jsHeapTotalBytes: map.get('JSHeapTotalSize') ?? null,
    domNodes: map.get('Nodes') ?? null,
    jsEventListeners: map.get('JSEventListeners') ?? null,
    documents: map.get('Documents') ?? null,
    layoutCount: map.get('LayoutCount') ?? null,
    recalcStyleCount: map.get('RecalcStyleCount') ?? null,
  };
}

function summarizeNumeric(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!valid.length) return { count: 0, start: null, end: null, min: null, max: null, avg: null, delta: null };
  const sum = valid.reduce((a, b) => a + b, 0);
  return {
    count: valid.length,
    start: valid[0],
    end: valid[valid.length - 1],
    min: Math.min(...valid),
    max: Math.max(...valid),
    avg: Number((sum / valid.length).toFixed(2)),
    delta: Number((valid[valid.length - 1] - valid[0]).toFixed(2)),
  };
}

function hasProcessMetrics(data) {
  return [data.residentBytes, data.privateBytes, data.handleCount, data.cpuPercent].some(Number.isFinite);
}

function aggregateScopeProcesses(processes, rootPid, prevCpuByKey, wallDeltaSec) {
  let residentSum = 0, residentCount = 0;
  let privateSum = 0, privateCount = 0;
  let handleSum = 0, handleCount = 0;
  let cpuPercentSum = 0, cpuPercentCount = 0;
  const byRole = {};
  const nextCpuByKey = new Map();

  for (const proc of processes) {
    const role = classifyProcessRole({ pid: proc.pid, rootPid, name: proc.name, command: proc.command });
    const key = proc.pid + ':' + (proc.creationId ?? '');
    let cpuPercent = null;
    if (typeof proc.cpuSeconds === 'number' && Number.isFinite(proc.cpuSeconds)) {
      nextCpuByKey.set(key, proc.cpuSeconds);
      const prev = prevCpuByKey.get(key);
      if (typeof prev === 'number' && wallDeltaSec > 0 && proc.cpuSeconds >= prev) {
        cpuPercent = Number((((proc.cpuSeconds - prev) / wallDeltaSec) * 100).toFixed(2));
        cpuPercentSum += cpuPercent;
        cpuPercentCount += 1;
      }
    }
    if (typeof proc.residentBytes === 'number') { residentSum += proc.residentBytes; residentCount += 1; }
    if (typeof proc.privateBytes === 'number') { privateSum += proc.privateBytes; privateCount += 1; }
    if (typeof proc.handleCount === 'number') { handleSum += proc.handleCount; handleCount += 1; }

    const bucket = (byRole[role] ??= {
      processCount: 0,
      residentBytes: null,
      privateBytes: null,
      handleCount: null,
      cpuPercent: null,
    });
    bucket.processCount += 1;
    if (typeof proc.residentBytes === 'number') bucket.residentBytes = (bucket.residentBytes ?? 0) + proc.residentBytes;
    if (typeof proc.privateBytes === 'number') bucket.privateBytes = (bucket.privateBytes ?? 0) + proc.privateBytes;
    if (typeof proc.handleCount === 'number') bucket.handleCount = (bucket.handleCount ?? 0) + proc.handleCount;
    if (typeof cpuPercent === 'number') bucket.cpuPercent = Number(((bucket.cpuPercent ?? 0) + cpuPercent).toFixed(2));
  }

  return {
    nextCpuByKey,
    snapshot: {
      processCount: processes.length,
      residentBytes: residentCount ? residentSum : null,
      privateBytes: privateCount ? privateSum : null,
      handleCount: handleCount ? handleSum : null,
      cpuPercent: cpuPercentCount ? Number(cpuPercentSum.toFixed(2)) : null,
      byRole,
    },
  };
}

export function createPerfSampler({
  runDir,
  enabled = false,
  intervalMs = 5000,
  cooldownSeconds = [],
  platform = process.platform,
  getDesktopRuntime,
  readCdpMetrics,
  isCdpBusy,
  osCollector,
} = {}) {
  const sampleFile = runDir ? path.join(runDir, 'resource-samples.ndjson') : null;
  const semantics = PLATFORM_RESOURCE_SEMANTICS[platform] ?? PLATFORM_RESOURCE_SEMANTICS.linux;
  const isolatedPids = new Map();
  const samples = [];
  let timer = null;
  const inFlight = new Set();
  let osInFlight = false;
  let retryIsolatedSpawn = false;
  let cdpInFlight = false;
  let activeCaseId = null;
  let activePhase = 'setup';
  let startedAt = null;
  let endedAt = null;
  let cooldownMs = 0;
  let expectedPeriodicTicks = 0;
  let skipped = 0;
  let errors = 0;
  let osErrors = 0;
  let cdpErrors = 0;
  let creationMismatchCount = 0;
  let lastOsAt = null;
  let prevDesktopCpu = new Map();
  let prevIsolatedCpu = new Map();
  let prevEvalCpu = process.cpuUsage();
  let prevEvalAt = Date.now();
  const overheadDurationsMs = [];
  let winSampler = null;
  let writeQueue = Promise.resolve();
  let closed = false;
  let inCooldown = false;
  let businessFinalized = false;

  if (!enabled) {
    return {
      enabled: false,
      start: async () => {},
      enterCase: async () => {},
      setPhase: () => {},
      leaveCase: async () => {},
      registerIsolatedPid: () => {},
      unregisterIsolatedPid: () => {},
      sampleNow: async () => null,
      runCooldown: async () => {},
      finalize: async () => ({ status: 'disabled' }),
      getSamples: () => [],
    };
  }

  if (!osCollector && platform === 'win32') {
    winSampler = createWindowsPersistentSampler();
  }

  async function collectOs(roots, { boundary = false, isolated = [] } = {}) {
    if (!roots.length) return [];
    if (osCollector) return osCollector(roots, { boundary, platform, isolated });
    if (platform === 'win32') return winSampler.query(roots, { timeoutMs: 2500, isolated });
    if (platform === 'linux') return collectLinuxSubtree(roots);
    return collectMacSubtree(roots, { boundary, timeoutMs: 2500 });
  }

  function readEvaluatorSnapshot(now) {
    const mem = process.memoryUsage();
    const cpuDelta = process.cpuUsage(prevEvalCpu);
    const wallMs = Math.max(1, now - prevEvalAt);
    prevEvalCpu = process.cpuUsage();
    prevEvalAt = now;
    const cpuPercent = Number((((cpuDelta.user + cpuDelta.system) / 1000 / wallMs) * 100).toFixed(2));
    return {
      pid: process.pid,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      cpuPercent,
    };
  }

  function enqueueWrite(entry) {
    if (!sampleFile) return;
    const line = JSON.stringify(entry) + '\n';
    writeQueue = writeQueue.then(() => appendFile(sampleFile, line, 'utf8')).catch(() => {
      errors += 1;
    });
  }

  function captureSample(trigger, options) {
    if (closed || (businessFinalized && trigger !== 'cooldown')) return Promise.resolve(null);
    const work = takeSample(trigger, options).finally(() => inFlight.delete(work));
    inFlight.add(work);
    return work;
  }

  // Start boundaries immediately without waiting for WMI or a renderer round-trip.
  async function beginBoundary(trigger) {
    const sample = captureSample(trigger, { boundary: true });
    await Promise.race([sample, new Promise(resolve => setImmediate(resolve))]);
  }

  async function finishBusiness() {
    if (timer) clearInterval(timer);
    timer = null;
    if (businessFinalized || closed) return;
    businessFinalized = true;
    await Promise.allSettled([...inFlight]);
    await takeSample('batch-end', { boundary: true });
  }

  async function takeSample(trigger, { boundary = false, cooldownOffsetSec = null } = {}) {
    const sampleStart = Date.now();
    const entry = {
      ts: sampleStart,
      trigger,
      inCooldown,
      caseId: activeCaseId,
      phase: activePhase,
      ...(cooldownOffsetSec !== null ? { cooldownOffsetSec } : {}),
      platform,
      desktop: null,
      isolated: null,
      cdp: null,
      evaluator: readEvaluatorSnapshot(sampleStart),
    };

    const tasks = [];

    // One process census covers both scopes. Snapshot the registration before a short tool exits.
    const isolated = new Map(isolatedPids);
    const isoRoots = [...isolated.keys()];
    entry.osExpected = Boolean(getDesktopRuntime || isoRoots.length);
    if (entry.osExpected && osInFlight) {
      skipped += 1;
      entry.osSkipped = true;
      if (trigger === 'isolated-spawn') retryIsolatedSpawn = true;
    } else if (entry.osExpected) {
      osInFlight = true;
      tasks.push((async () => {
        try {
          const runtime = getDesktopRuntime?.();
          const desktopRootPid = Number.isInteger(runtime?.pid) && runtime.pid > 0 ? runtime.pid : null;
          const roots = desktopRootPid ? [desktopRootPid, ...isoRoots] : isoRoots;
          if (getDesktopRuntime && !desktopRootPid) entry.desktopMissing = true;
          if (!roots.length) return;
          const procs = await collectOs(roots, { boundary, isolated: isoRoots });
          const wallDeltaSec = lastOsAt ? Math.max(0.001, (sampleStart - lastOsAt) / 1000) : 0;
          const iso = filterProcessSubtree(procs, isoRoots);
          if (desktopRootPid) {
            const tree = filterProcessSubtree(procs, [desktopRootPid]).filter(p => !iso.includes(p));
            const rootProc = tree.find(p => p.pid === desktopRootPid);
            const sameStart = !runtime.creationId || String(rootProc?.creationId ?? '').replace(/\s+/g,' ') ===
              String(runtime.creationId).replace(/\s+/g,' ');
            const validMacRoot = platform !== 'darwin' || isElectronExecutable(rootProc?.name, 'darwin');
            if (!rootProc || !sameStart || !validMacRoot) {
              entry.desktopMissing = true;
              if (rootProc) {
                creationMismatchCount += 1;
                entry.desktopIdentityMismatch = true;
              }
              prevDesktopCpu.clear();
            } else {
              const agg = aggregateScopeProcesses(tree, desktopRootPid, prevDesktopCpu, wallDeltaSec);
              prevDesktopCpu = agg.nextCpuByKey;
              if (hasProcessMetrics(agg.snapshot)) entry.desktop = agg.snapshot;
              else entry.desktopMissing = true;
            }
          }
          if (iso.length) {
            // A Bun/Node fixture is not Electron. Classify it using its own executable.
            const agg = aggregateScopeProcesses(iso, null, prevIsolatedCpu, wallDeltaSec);
            prevIsolatedCpu = agg.nextCpuByKey;
            if (hasProcessMetrics(agg.snapshot)) {
              const labels = iso.filter(p => isolated.has(p.pid)).map(p => isolated.get(p.pid));
              entry.isolated = { ...agg.snapshot, labels: [...new Set(labels)] };
            }
          } else prevIsolatedCpu.clear();
          if (isoRoots.length && !entry.isolated) entry.isolatedMissing = true;
          lastOsAt = sampleStart;
        } catch (error) {
          if (error?.code === 'SAMPLER_BACKOFF') {
            skipped += 1;
            entry.osSkipped = true;
            entry.osBackoff = true;
          } else {
            errors += 1;
            osErrors += 1;
            entry.osError = String(error?.message || error);
          }
        } finally {
          osInFlight = false;
          if (retryIsolatedSpawn) {
            retryIsolatedSpawn = false;
            if (isolatedPids.size && !businessFinalized) {
              captureSample('isolated-spawn-retry', { boundary: true }).catch(() => {});
            }
          }
        }
      })());
    }

    // 2. CDP Performance.getMetrics sampling (independent of OS, respects busy lock)
    if (readCdpMetrics) {
      if (cdpInFlight || (!boundary && isCdpBusy?.())) {
        skipped += 1;
        entry.cdpSkipped = true;
      } else {
        cdpInFlight = true;
        tasks.push((async () => {
          try {
            const raw = await readCdpMetrics({ timeoutMs: 1500 });
            const metrics = Array.isArray(raw) ? normalizeCdpMetrics(raw) : raw;
            if (metrics && [metrics.jsHeapUsedBytes, metrics.jsHeapTotalBytes, metrics.domNodes,
              metrics.jsEventListeners, metrics.documents, metrics.layoutCount, metrics.recalcStyleCount].some(Number.isFinite)) {
              entry.cdp = metrics;
            }
          } catch (error) {
            errors += 1;
            cdpErrors += 1;
            entry.cdpError = String(error?.message || error);
          } finally {
            cdpInFlight = false;
          }
        })());
      }
    }

    await Promise.all(tasks);
    const overheadMs = Date.now() - sampleStart;
    overheadDurationsMs.push(overheadMs);
    entry.samplerDurationMs = overheadMs;
    samples.push(entry);
    enqueueWrite(entry);
    return entry;
  }

  function summarizeScope(scopeSamples) {
    const desktopResident = summarizeNumeric(scopeSamples.map(s => s.desktop?.residentBytes));
    const desktopPrivate = summarizeNumeric(scopeSamples.map(s => s.desktop?.privateBytes));
    const desktopHandles = summarizeNumeric(scopeSamples.map(s => s.desktop?.handleCount));
    const desktopCpu = summarizeNumeric(scopeSamples.map(s => s.desktop?.cpuPercent));
    const desktopProcs = summarizeNumeric(scopeSamples.map(s => s.desktop?.processCount));
    const jsHeapUsed = summarizeNumeric(scopeSamples.map(s => s.cdp?.jsHeapUsedBytes));
    const jsHeapTotal = summarizeNumeric(scopeSamples.map(s => s.cdp?.jsHeapTotalBytes));
    const domNodes = summarizeNumeric(scopeSamples.map(s => s.cdp?.domNodes));
    const listeners = summarizeNumeric(scopeSamples.map(s => s.cdp?.jsEventListeners));
    const isolatedResident = summarizeNumeric(scopeSamples.map(s => s.isolated?.residentBytes));
    const isolatedCpu = summarizeNumeric(scopeSamples.map(s => s.isolated?.cpuPercent));

    const byRole = {};
    for (const s of scopeSamples) {
      for (const [role, data] of Object.entries(s.desktop?.byRole ?? {})) {
        const list = (byRole[role] ??= { resident: [], private: [], cpu: [], handles: [], procs: [] });
        if (typeof data.residentBytes === 'number') list.resident.push(data.residentBytes);
        if (typeof data.privateBytes === 'number') list.private.push(data.privateBytes);
        if (typeof data.cpuPercent === 'number') list.cpu.push(data.cpuPercent);
        if (typeof data.handleCount === 'number') list.handles.push(data.handleCount);
        if (typeof data.processCount === 'number') list.procs.push(data.processCount);
      }
    }
    const roleSummary = {};
    for (const [role, list] of Object.entries(byRole)) {
      roleSummary[role] = {
        processCountMax: list.procs.length ? Math.max(...list.procs) : null,
        residentBytes: summarizeNumeric(list.resident),
        privateBytes: summarizeNumeric(list.private),
        cpuPercent: summarizeNumeric(list.cpu),
        handleCount: summarizeNumeric(list.handles),
      };
    }

    return {
      sampleCount: scopeSamples.length,
      desktop: {
        processCount: desktopProcs,
        residentBytes: desktopResident,
        privateBytes: desktopPrivate,
        handleCount: desktopHandles,
        cpuPercent: desktopCpu,
        byRole: roleSummary,
      },
      cdp: {
        jsHeapUsedBytes: jsHeapUsed,
        jsHeapTotalBytes: jsHeapTotal,
        domNodes,
        jsEventListeners: listeners,
      },
      isolated: {
        sampleCount: scopeSamples.filter(s => s.isolated).length,
        residentBytes: isolatedResident,
        cpuPercent: isolatedCpu,
      },
    };
  }

  return {
    enabled: true,
    async start() {
      startedAt = Date.now();
      activePhase = 'setup';
      try { winSampler?.start(); } catch { /* failed startup is isolated and retried after backoff */ }
      await beginBoundary('batch-start');
      timer = setInterval(() => {
        expectedPeriodicTicks += 1;
        captureSample('periodic', { boundary: false }).catch(() => {});
      }, intervalMs);
      timer.unref?.();
    },
    async enterCase(caseId, phase = 'setup') {
      activeCaseId = caseId;
      activePhase = phase;
      await beginBoundary('case-start');
    },
    setPhase(phase, caseId = activeCaseId) {
      activeCaseId = caseId;
      activePhase = phase;
    },
    async leaveCase(caseId) {
      activeCaseId = caseId;
      activePhase = 'settling';
      await beginBoundary('case-end');
      activeCaseId = null;
      activePhase = 'idle';
    },
    registerIsolatedPid(pid, label = 'isolated') {
      if (Number.isInteger(pid) && pid > 0) isolatedPids.set(pid, label);
    },
    unregisterIsolatedPid(pid) {
      isolatedPids.delete(pid);
    },
    sampleNow: captureSample,
    async runCooldown(offsets = cooldownSeconds, signal) {
      const cdStart = Date.now();
      await finishBusiness();
      const sorted = [...new Set((offsets ?? []).filter(n => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
      if (!sorted.length) return;
      inCooldown = true;
      activeCaseId = null;
      activePhase = 'cooldown';
      for (const sec of sorted) {
        if (signal?.aborted) break;
        const waitMs = Math.max(0, cdStart + sec * 1000 - Date.now());
        try {
          await sleep(waitMs, undefined, { signal });
        } catch {
          break;
        }
        await captureSample('cooldown', { boundary: true, cooldownOffsetSec: sec });
      }
      cooldownMs = Date.now() - cdStart;
    },
    async finalize() {
      await finishBusiness();
      closed = true;
      await Promise.allSettled([...inFlight]);
      await writeQueue;
      winSampler?.close();
      samples.sort((a,b) => a.ts - b.ts);
      endedAt = Date.now();

      const nonCooldownSamples = samples.filter(s => !s.inCooldown && s.trigger !== 'cooldown');
      const cooldownSamples = samples.filter(s => s.inCooldown || s.trigger === 'cooldown');
      const evalSummary = {
        rssBytes: summarizeNumeric(samples.map(s => s.evaluator?.rssBytes)),
        heapUsedBytes: summarizeNumeric(samples.map(s => s.evaluator?.heapUsedBytes)),
        cpuPercent: summarizeNumeric(samples.map(s => s.evaluator?.cpuPercent)),
        samplerDurationMs: summarizeNumeric(overheadDurationsMs),
        workerRestarts: winSampler?.restarts ?? 0,
      };

      const caseIds = [...new Set(nonCooldownSamples.map(s => s.caseId).filter(Boolean))];
      const caseSummaries = {};
      for (const id of caseIds) {
        const grouped = nonCooldownSamples.filter(s => s.caseId === id);
        const late = grouped.filter(s => s.phase === 'late-settlement');
        caseSummaries[id] = summarizeScope(grouped.filter(s => s.phase !== 'late-settlement'));
        if (late.length) caseSummaries[id].lateSettlement = summarizeScope(late);
      }

      // A skipped channel already has an entry for that tick. Never count it twice.
      const osExpected = samples.filter(s => s.osExpected).length;
      const osValid = samples.filter(s => s.desktop || s.isolated).length;
      const cdpValid = samples.filter(s => s.cdp).length;
      const cooldownCdpValid = cooldownSamples.filter(s => s.cdp).length;
      const cdpExpected = readCdpMetrics ? samples.length : 0;
      const osSkippedCount = samples.filter(s => s.osSkipped).length;
      const cdpSkippedCount = samples.filter(s => s.cdpSkipped).length;
      const ratio = (valid, expected) => expected ? Number((valid / expected).toFixed(4)) : null;
      const osCoverage = ratio(osValid, osExpected);
      const cdpCoverage = ratio(cdpValid, cdpExpected);
      const validSamples = samples.filter(s => s.desktop || s.cdp || s.isolated).length;
      const eligibleSamples = samples.filter(s => s.osExpected || readCdpMetrics).length;
      const coverage = ratio(validSamples, eligibleSamples) ?? 0;
      const scopeMissing = samples.some(s => s.desktopMissing || s.isolatedMissing);
      const status = validSamples === 0
        ? 'failed'
        : (errors || skipped || creationMismatchCount || scopeMissing || osValid < osExpected || cdpValid < cdpExpected
          ? 'partial' : 'ok');

      return {
        status,
        file: sampleFile ? path.basename(sampleFile) : null,
        intervalMs,
        cooldownSeconds: [...(cooldownSeconds ?? [])],
        cooldownMs,
        startedAt,
        endedAt,
        samples: samples.length,
        businessSamples: nonCooldownSamples.length,
        cooldownSamples: cooldownSamples.length,
        validSamples,
        eligibleSamples,
        expectedPeriodicTicks,
        skipped,
        errors,
        osErrors,
        cdpErrors,
        creationMismatchCount,
        coverage,
        channels: {
          os: { valid: osValid, total: osExpected, errors: osErrors, skipped: osSkippedCount, coverage: osCoverage },
          cdp: { valid: cdpValid, total: cdpExpected, errors: cdpErrors, skipped: cdpSkippedCount, coverage: cdpCoverage, cooldownValid: cooldownCdpValid },
        },
        platform,
        semantics,
        overall: summarizeScope(nonCooldownSamples),
        cooldown: cooldownSamples.map(s => ({
          offsetSec: s.cooldownOffsetSec,
          ts: s.ts,
          desktopResidentBytes: s.desktop?.residentBytes ?? null,
          desktopPrivateBytes: s.desktop?.privateBytes ?? null,
          desktopHandles: s.desktop?.handleCount ?? null,
          jsHeapUsedBytes: s.cdp?.jsHeapUsedBytes ?? null,
          domNodes: s.cdp?.domNodes ?? null,
          jsEventListeners: s.cdp?.jsEventListeners ?? null,
        })),
        evaluatorOverhead: evalSummary,
        cases: caseSummaries,
      };
    },
    getSamples: () => samples,
  };
}
