import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';

export function cleanText(text) {
  return String(text)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9_.+/=-]+/gi, '$1 [REDACTED]')
    .replace(/([?&](?:access_token|refresh_token|api_key|(?:client|owner|host)[-_]?token|token|code|password|secret|client_secret)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/((?:authorization|set-cookie|cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|(?:host|owner|client)[-_]?token|client[-_]?secret|\btoken|secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^,\s;}"']+)/gi, '$1[REDACTED]');
}

function redactValue(key, value) {
  const sensitive = /^(authorization|proxy-authorization|set-cookie|cookie|password|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|(?:host|owner|client)[-_]?token|client[-_]?secret)$/i.test(key);
  if (sensitive || (key.toLowerCase() === 'token' && typeof value === 'string')) return '[REDACTED]';
  return typeof value === 'string' ? cleanText(value) : value;
}

const retryableRename = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function atomicWrite(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, file);
        break;
      } catch (error) {
        if (process.platform !== 'win32' || !retryableRename.has(error?.code) || attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export function saveJson(file, data) {
  return atomicWrite(file, JSON.stringify(data, redactValue, 2) + '\n');
}

export function errorDetail(error) {
  return { type: error?.name || 'Error', message: cleanText(error?.message ?? error),
    ...(error?.code ? {code: error.code} : {}), ...(error?.connectionPhase ? {connectionPhase: error.connectionPhase} : {}) };
}
