import { existsSync } from 'node:fs';
import path from 'node:path';

export const platformBinary = name => name + (process.platform === 'win32' ? '.exe' : '');

export function resolveBun(config) {
  if (config?.bunPath) return config.bunPath;
  if (config?.clientRoot) {
    const sidecar = path.join(config.clientRoot, 'apps/desktop/resources/sidecars', platformBinary('bun'));
    if (existsSync(sidecar)) return sidecar;
  }
  return platformBinary('bun');
}

export function pythonCandidates(pythonPath, clientRoot) {
  if (pythonPath) return [pythonPath];
  const list = [];
  if (process.platform === 'win32' && clientRoot) {
    const sidecar = path.join(clientRoot, 'apps/desktop/resources/sidecars/python/python.exe');
    if (existsSync(sidecar)) list.push(sidecar);
  }
  return [...list, ...(process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])];
}
