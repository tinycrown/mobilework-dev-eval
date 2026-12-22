import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEngineConnection } from '../src/engine-connection.mjs';

async function engineFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mw-eval-engine-conn-'));
  const clientRoot = path.join(root, 'release-client');
  const externalRuntimeDir = path.join(root, 'external-runtime');
  t.after(() => rm(root, { recursive: true, force: true }));

  const tarName = 'mobile-coder-engine-0.1.3.tgz';
  const tarBody = Buffer.from('stub-engine-tarball');
  const tarSha = createHash('sha256').update(tarBody).digest('hex');

  await mkdir(path.join(clientRoot, 'vendor/mobile-coder'), { recursive: true });
  await mkdir(path.join(clientRoot, 'vendor/mobile-coder-runtime/node_modules/@mobile-coder/engine'), { recursive: true });
  await mkdir(externalRuntimeDir, { recursive: true });
  await writeFile(path.join(clientRoot, 'vendor/mobile-coder', tarName), tarBody);
  await writeFile(path.join(clientRoot, 'vendor/mobile-coder/SHA256SUMS.json'), JSON.stringify({ [tarName]: tarSha }));
  await writeFile(
    path.join(clientRoot, 'vendor/mobile-coder-runtime/node_modules/@mobile-coder/engine/package.json'),
    JSON.stringify({ name: '@mobile-coder/engine', version: '0.1.3' }),
  );
  const runtime = path.join(clientRoot, 'vendor/mobile-coder-runtime');
  return { clientRoot, runtime, externalRuntimeDir, tarSha, helper: path.join(runtime,'install-dependencies.mjs'),
    config: { MW_EVAL_ENGINE_CONFIG: path.join(clientRoot, 'vendor/mobile-coder/SHA256SUMS.json') } };
}

test('createEngineConnection resolves engine under explicit clientRoot and accepts external absolute proxyPortFile', async t => {
  const { clientRoot, externalRuntimeDir, tarSha } = await engineFixture(t);
  let status=200,providers=['mw-auto'],followed=false;
  const server = createServer((req, res) => {
    if (req.url === '/p/health') {
      res.writeHead(status, { 'content-type': 'application/json', location:'/redirected' });
      res.end(JSON.stringify({ ok: true, providers }));
      return;
    }
    followed=true;
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const portFile = path.join(externalRuntimeDir, 'model-proxy-port');
  await writeFile(portFile, String(server.address().port));

  const conn = createEngineConnection(clientRoot);
  assert.equal(conn.engineEntry, path.join(clientRoot, 'vendor/mobile-coder-runtime/serve.ts'));
  assert.equal(conn.targetPath(conn.engineEntry), true);
  assert.equal(conn.targetPath(portFile), false);

  await assert.rejects(
    conn.engineProfile({ MW_EVAL_PROXY_PORT_FILE: 'relative/model-proxy-port', MW_EVAL_PROXY_WAIT_S: '0' }),
    error => error.blocked === true && /absolute MW_EVAL_PROXY_PORT_FILE/.test(error.message),
  );

  const profile = await conn.engineProfile({ MW_EVAL_PROXY_PORT_FILE: portFile, MW_EVAL_PROXY_WAIT_S: '1' });
  assert.equal(profile.source, 'desktop-proxy');
  assert.equal(profile.host, 'http://127.0.0.1:' + server.address().port);
  assert.equal(profile.release.version, '0.1.3');
  assert.equal(profile.release.archive_sha256, tarSha);
  assert.equal(profile.release.installation, 'version-only');
  const probe=()=>conn.engineProfile({MW_EVAL_PROXY_PORT_FILE:portFile,MW_EVAL_PROXY_WAIT_S:'0'});
  for (status of [503,401]) await assert.rejects(probe(),e=>e.blocked && e.message.includes('HTTP '+status));
  status=302;
  await assert.rejects(probe(),e=>e.blocked);
  assert.equal(followed,false);
  status=200;
  providers='other-mw-auto';
  await assert.rejects(probe(),e=>e.blocked);
});

test('same-version stale Coder installations are blocked before proxy access or local launch', async t => {
  const {clientRoot, runtime, helper, config} = await engineFixture(t);
  const stamp = path.join(runtime, 'node_modules/.mobilework-install-inputs.json');
  await writeFile(helper, `
    import {readFileSync} from 'node:fs';
    import {join} from 'node:path';
    export function hasStaleDependencies({cwd}) {
      return readFileSync(join(cwd,'node_modules/.mobilework-install-inputs.json'),'utf8') !== 'current';
    }
    export function installMobileCoderDependencies(){ throw Error('must not install'); }
  `);
  const conn = createEngineConnection(clientRoot);
  const stale = e => e.status === 'blocked' && e.blocked && e.message.includes('安装摘要') && e.message.includes('setup.mjs');
  await writeFile(stamp, 'previous');
  await assert.rejects(conn.engineProfile(config), stale);
  await assert.rejects(conn.engineProfile({MW_EVAL_PROXY_WAIT_S:'0'}), stale);
  const existing = await conn.engineProfile({MW_EVAL_ENGINE_URL:'http://127.0.0.1:9000'});
  assert.equal(existing.release.installation,'external');
  await writeFile(stamp, 'current');
  const profile = await conn.engineProfile(config);
  assert.equal(profile.release.installation,'inputs-verified');
  await writeFile(stamp, 'previous');
  await assert.rejects(conn.connect(profile, {workspace:runtime}, runtime), stale);
});

test('legacy checkouts remain usable, but a broken or inconclusive checker cannot pass', async t => {
  for (const [code,legacy] of [
    ['export function installMobileCoderDependencies() {}',true],
    ["import './missing.mjs'; export const hasStaleDependencies=()=>false",false],
    ['export const hasStaleDependencies=()=>undefined',false],
  ]) {
    const {clientRoot,helper,config} = await engineFixture(t);
    await writeFile(helper,code);
    const check = createEngineConnection(clientRoot).engineProfile(config);
    if (legacy) assert.equal((await check).release.installation,'version-only');
    else await assert.rejects(check,e=>e.blocked && e.message.includes('setup.mjs'));
  }
});
