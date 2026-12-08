import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';

export function cleanText(text) {
  return String(text)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9_.+/=-]+/gi, '$1 [REDACTED]')
    .replace(/([?&](?:access_token|refresh_token|api_key|token|code|password)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/((?:authorization|set-cookie|cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|host[-_]?token|password)\s*[:=]\s*)["']?[^,\s;}"']+/gi, '$1[REDACTED]');
}

function redactValue(key, value) {
  const sensitive = /^(authorization|proxy-authorization|set-cookie|cookie|password|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|host[-_]?token|client[-_]?secret)$/i.test(key);
  if (sensitive || (key.toLowerCase() === 'token' && typeof value === 'string')) return '[REDACTED]';
  return typeof value === 'string' ? cleanText(value) : value;
}

export async function atomicWrite(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export function saveJson(file, data) {
  return atomicWrite(file, JSON.stringify(data, redactValue, 2) + '\n');
}

export function errorDetail(error) {
  return { type: error?.name || 'Error', message: cleanText(error?.message ?? error),
    ...(error?.code ? {code: error.code} : {}), ...(error?.connectionPhase ? {connectionPhase: error.connectionPhase} : {}) };
}
