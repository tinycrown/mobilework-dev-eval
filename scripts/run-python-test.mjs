import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';

const candidates = process.platform === 'win32'
  ? [['python', []], ['py', ['-3']], ['python3', []]]
  : [['python3', []], ['python', []]];

// Fall back to the client sidecar Python when system PATH has no Python.
try {
  const config = await loadConfig();
  const sidecar = process.platform === 'win32'
    ? path.join(config.clientRoot, 'apps/desktop/resources/sidecars/python/python.exe')
    : path.join(config.clientRoot, 'apps/desktop/resources/sidecars/python/bin/python3');
  if (existsSync(sidecar)) candidates.push([sidecar, []]);
} catch { /* ignore config errors */ }

let found = null;
for (const [cmd, prefix] of candidates) {
  const probe = spawnSync(cmd, [...prefix, '--version'], { stdio: 'ignore', windowsHide: true });
  if (probe.status === 0) {
    found = [cmd, prefix];
    break;
  }
}

if (!found) {
  console.error('未找到可用的 Python 解释器（已尝试：' + candidates.map(([cmd]) => cmd).join(', ') + '）');
  process.exit(1);
}

const [cmd, prefix] = found;
const run = spawnSync(cmd, [...prefix, 'test/office-audit-label.test.py'], { stdio: 'inherit', windowsHide: true });
process.exit(run.status ?? 1);
