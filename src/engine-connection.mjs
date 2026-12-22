import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { probeProxyHealth } from './proxy-health.mjs';
import { mkdir, readFile, stat, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export function failure(status, message) {
  return Object.assign(new Error(message), { status, blocked: status === 'blocked' });
}

export function redact(value) {
  return String(value ?? '').replace(/(Bearer\s+|Basic\s+)[A-Za-z0-9+/=._-]{6,}/gi, '$1[redacted]')
    .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|authorization|cookie)["']?\s*[:=]\s*["']?)[^"',\s;}]+/gi, '$1[redacted]');
}

function localBase(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw failure('blocked', 'MW_EVAL_ENGINE_URL requires a loopback engine URL without embedded credentials');
  }
  return url.href;
}

function isWithinRoot(baseDir, file) {
  const rel = path.relative(baseDir, path.resolve(file));
  return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
}

export function createEngineConnection(clientRoot) {
  if (typeof clientRoot !== 'string' || !clientRoot.trim()) {
    throw failure('blocked', 'Missing clientRoot for engine connection');
  }
  const root = path.resolve(clientRoot);
  const engineEntry = path.join(root, 'vendor/mobile-coder-runtime/serve.ts');
  const runtimeDir = path.dirname(engineEntry);
  const checksumFile = path.join(root, 'vendor/mobile-coder/SHA256SUMS.json');

  function targetPath(file) {
    return isWithinRoot(root, file);
  }

  async function targetRelease() {
    const checksums = JSON.parse(await readFile(checksumFile, 'utf8'));
    const tar = Object.keys(checksums).find(n => /^mobile-coder-engine-.*\.tgz$/.test(n));
    if (!tar) throw failure('blocked', 'Target vendor engine archive is not declared');
    const actual = createHash('sha256').update(await readFile(path.join(root, 'vendor/mobile-coder', tar))).digest('hex');
    if (actual !== checksums[tar]) throw failure('blocked', 'Target engine archive digest mismatch');
    const version = tar.slice('mobile-coder-engine-'.length, -4);
    return { version, archive_sha256: actual };
  }

  // A same-version rebuild can leave the previous pnpm installation in place.
  // Use the selected checkout's read-only check. Never install or reset from a test.
  async function localRelease() {
    const release = await targetRelease();
    const setup = '请在目标客户端根目录执行 node vendor/mobile-coder-runtime/setup.mjs';
    const installed = await readFile(path.join(runtimeDir, 'node_modules/@mobile-coder/engine/package.json'), 'utf8')
      .then(JSON.parse).catch(() => null);
    if (installed?.name !== '@mobile-coder/engine' || installed.version !== release.version) {
      throw failure('blocked', '本地 Coder 引擎未安装或版本不匹配。' + setup);
    }
    const helper = path.join(runtimeDir, 'install-dependencies.mjs');
    let installation = 'version-only';
    try {
      // Only a missing helper or missing export is a legacy checkout. Import or
      // validation errors in a supported checkout must not disable the check.
      const present = await stat(helper).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (present) {
        const installer = await import(pathToFileURL(helper).href);
        if ('hasStaleDependencies' in installer) {
          const stale = await installer.hasStaleDependencies({ cwd: runtimeDir });
          if (stale !== false) throw Error(stale === true ? '安装摘要缺失或与当前仓库不一致' : '未返回有效的检查结果');
          installation = 'inputs-verified';
        }
      }
    } catch (error) {
      throw failure('blocked', '无法确认本地 Coder 引擎依赖。' + redact(error.message).slice(0, 300) + '。' + setup);
    }
    return { ...release, installation };
  }

  async function engineProfile(env) {
    let model;
    if (env.MW_EVAL_ENGINE_PROVIDER || env.MW_EVAL_ENGINE_MODEL) {
      if (!env.MW_EVAL_ENGINE_PROVIDER || !env.MW_EVAL_ENGINE_MODEL) {
        throw failure('blocked', 'Set both MW_EVAL_ENGINE_PROVIDER and MW_EVAL_ENGINE_MODEL');
      }
      model = { providerID: env.MW_EVAL_ENGINE_PROVIDER, modelID: env.MW_EVAL_ENGINE_MODEL };
    }
    if (env.MW_EVAL_ENGINE_BINARY) {
      throw failure('blocked', 'Use the public checkout vendor/mobile-coder-runtime/serve.ts only; remove MW_EVAL_ENGINE_BINARY');
    }
    if (env.MW_EVAL_ENGINE_URL) {
      return {
        release: { ...await targetRelease(), installation: 'external' },
        base: localBase(env.MW_EVAL_ENGINE_URL),
        password: env.MW_EVAL_ENGINE_PASSWORD,
        username: env.MW_EVAL_ENGINE_USERNAME || 'opencode',
        model,
        source: 'running-public-engine',
      };
    }
    const bun = env.MW_EVAL_BUN || 'bun';
    const release = await localRelease();
    if (env.MW_EVAL_ENGINE_CONFIG) {
      const configFile = path.resolve(env.MW_EVAL_ENGINE_CONFIG);
      if (!(await stat(configFile).catch(() => null))?.isFile()) {
        throw failure('blocked', 'Engine configuration file unavailable: ' + configFile);
      }
      return { bun, release, model, configFile, source: 'explicit-config' };
    }
    model ??= { providerID: 'mw-auto', modelID: 'auto' };
    const waitS = Number(env.MW_EVAL_PROXY_WAIT_S ?? 5);
    if (!Number.isFinite(waitS) || waitS < 0) throw failure('blocked', 'Invalid MW_EVAL_PROXY_WAIT_S');
    const proxyPortFile = env.MW_EVAL_PROXY_PORT_FILE;
    if (!proxyPortFile || !path.isAbsolute(proxyPortFile)) {
      throw failure('blocked', 'Expected an absolute MW_EVAL_PROXY_PORT_FILE path, or MW_EVAL_ENGINE_CONFIG');
    }
    const until = Date.now() + waitS * 1000;
    let reason = 'No desktop proxy port';
    do {
      try {
        const port = Number((await readFile(proxyPortFile, 'utf8')).trim());
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid desktop proxy port');
        const host = 'http://127.0.0.1:' + port;
        const health = await probeProxyHealth(host,model.providerID,AbortSignal.timeout(2000));
        if (!health.ok) throw Error('Desktop model proxy health HTTP ' + health.status);
        if (!health.available) {
          throw Error('Provider is not registered: ' + model.providerID);
        }
        return { bun, release, host, model, source: 'desktop-proxy' };
      } catch (e) { reason = redact(e.message); }
      if (Date.now() < until) await delay(Math.min(650, until - Date.now()));
    } while (Date.now() < until);
    throw failure('blocked', 'Desktop model proxy unavailable. Check login, selected provider and model-proxy-port. ' + reason);
  }

  async function connect(profile, job, evidence, { protocolFixture = false } = {}) {
    let child, exit, stderr = '', base = profile.base, password = profile.password;
    let closed = false;
    async function close() {
      if (closed || !child) return;
      closed = true;
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([exit, delay(2500, null, { ref: false })]);
    }
    try {
      if (!base) {
        // A profile can survive a proxy wait or be reused across several runs.
        const current = await localRelease();
        if (current.archive_sha256 !== profile.release.archive_sha256 || current.installation !== profile.release.installation) {
          throw failure('blocked', 'Coder 引擎在预检后发生变化，请重新创建测试配置');
        }
        const runtime = path.join(evidence, 'runtime');
        const dirs = Object.fromEntries(['home', 'config', 'data', 'cache', 'state'].map(k => [k, path.join(runtime, k)]));
        await Promise.all(Object.values(dirs).map(d => mkdir(d, { recursive: true })));
        password = randomBytes(24).toString('hex');
        const startEnv = {
          ...process.env,
          HOME: dirs.home,
          USERPROFILE: dirs.home,
          XDG_CONFIG_HOME: dirs.config,
          XDG_DATA_HOME: dirs.data,
          XDG_CACHE_HOME: dirs.cache,
          XDG_STATE_HOME: dirs.state,
          MOBILE_CODER_SERVER_USERNAME: 'opencode',
          MOBILE_CODER_SERVER_PASSWORD: password,
          MOBILE_CODER_DISABLE_MODELS_FETCH: '1',
          MOBILE_CODER_DISABLE_PROJECT_CONFIG: '1',
          MOBILE_CODER_DISABLE_AUTOUPDATE: '1',
          MOBILE_CODER_CONFIG: profile.configFile || '',
          MOBILE_CODER_CONFIG_DIR: '',
          MOBILE_CODER_CONFIG_CONTENT: '',
        };
        for (const key of Object.keys(startEnv)) {
          if (/^MOBILE_(?:CODER_DEV_PROC|WORK(?:UAT)?_(?:PUB|ENT|DEV)_PROC)$/i.test(key)) delete startEnv[key];
        }
        startEnv.MOBILE_WORKUAT_PUB_PROC = '1';
        startEnv.MOBILEWORK_ENV_NAME = 'uat';
        startEnv.MC_SDK_ENGINE_STATE_ROOT = dirs.state;
        startEnv.BUN_RUNTIME_TRANSPILER_CACHE_PATH = path.join(runtime, '.bun-transpiler-cache');
        if (protocolFixture && profile.source === 'explicit-config') {
          const folder = path.join(dirs.config, 'mobile-coder');
          await mkdir(folder, { recursive: true });
          await writeFile(path.join(folder, 'mobile-coder.json'), JSON.stringify({ sandbox: { enabled: false }, plugin: [] }));
        }
        if (profile.host) {
          const { providerID, modelID } = profile.model;
          startEnv.MOBILE_CODER_CONFIG_CONTENT = JSON.stringify({
            model: providerID + '/' + modelID,
            small_model: providerID + '/' + modelID,
            enabled_providers: [providerID],
            provider: {
              [providerID]: {
                npm: '@ai-sdk/openai-compatible',
                options: { baseURL: profile.host + '/p/' + encodeURIComponent(providerID), apiKey: 'proxy' },
                models: { [modelID]: { name: modelID } },
              },
            },
          });
        }
        child = spawn(
          profile.bun,
          [engineEntry, 'serve', '--hostname', '127.0.0.1', '--port', '0', '--sandbox-runtime-dir', runtime, '--sandbox-workspace-dir', job.workspace],
          { cwd: job.workspace, env: startEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        exit = new Promise(resolve => { child.once('error', resolve); child.once('exit', resolve); });
        child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-1600); });
        let timer;
        try {
          base = await new Promise((resolve, reject) => {
            let buffer = '';
            child.stdout.on('data', chunk => {
              buffer = (buffer + chunk.toString()).slice(-4096);
              const match = buffer.match(/https?:\/\/127\.0\.0\.1:\d+/);
              if (match) resolve(match[0]);
            });
            child.once('error', e => reject(failure('blocked', redact(e.message))));
            child.once('exit', code => reject(failure('blocked', 'Engine exited during startup (' + code + '). ' + redact(stderr))));
            timer = setTimeout(() => reject(failure('blocked', 'Target SDK did not announce a loopback port in 90s. ' + redact(stderr))), 90000);
          });
        } finally { clearTimeout(timer); }
      }
      function request(endpoint, options = {}) {
        const url = new URL(endpoint, base);
        url.searchParams.set('directory', job.workspace);
        const headers = password ? { authorization: 'Basic ' + Buffer.from((profile.username || 'opencode') + ':' + password).toString('base64') } : {};
        if (options.body !== undefined) headers['content-type'] = 'application/json';
        return fetch(url, { ...options, headers, redirect: 'error' });
      }
      async function api(endpoint, payload, signal = AbortSignal.timeout(10000)) {
        const response = await request(endpoint, { method: payload === undefined ? 'GET' : 'POST', body: payload === undefined ? undefined : JSON.stringify(payload), signal });
        const body = await response.text();
        if (!response.ok) throw failure([401, 403].includes(response.status) ? 'blocked' : 'failed', 'Engine ' + endpoint + ' HTTP ' + response.status + ' ' + redact(body).slice(0, 1200));
        return body.trim() ? JSON.parse(body) : null;
      }
      const health = await api('/global/health');
      if (!health?.healthy || !health.version) throw failure('blocked', 'Engine health response has no version or ready state');
      if (process.env.MW_EVAL_EXPECTED_ENGINE_VERSION && health.version !== process.env.MW_EVAL_EXPECTED_ENGINE_VERSION) {
        throw failure('blocked', 'Unexpected engine version ' + health.version);
      }
      const identity = await api('/mc-sdk/identity');
      const realRoot = await realpath(root).catch(() => root);
      const installedEntry = identity.engineEntry && path.isAbsolute(identity.engineEntry) ? await realpath(identity.engineEntry).catch(() => null) : null;
      const entryInsideCheckout = installedEntry && (isWithinRoot(root, installedEntry) || isWithinRoot(realRoot, installedEntry));
      if (identity.engine !== '@mobile-coder/engine' || identity.version !== profile.release.version || health.version !== profile.release.version
         || !entryInsideCheckout || (child && child.pid !== identity.pid)) {
        throw failure('blocked', 'Engine identity does not belong to this public checkout');
      }
      return {
        api,
        request,
        close,
        version: health.version,
        pid: identity.pid,
        identity: {
          engine: identity.engine,
          engineEntry: installedEntry,
          runtimeVersion: identity.runtimeVersion,
          version: identity.version,
          installation: profile.release.installation,
          archive_sha256: profile.release.archive_sha256,
        },
      };
    } catch (e) { await close(); throw failure('blocked', redact(e.message)); }
  }

  return { root, engineEntry, targetPath, engineProfile, connect, failure, redact };
}
