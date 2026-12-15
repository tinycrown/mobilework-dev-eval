import path from 'node:path';
import { realpath, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspectProduct } from './product.mjs';
import { isElectronExecutable, lookupProcessExecutable, lookupTcpListenerPids } from './platform-process.mjs';
const blocked = (message,code,cause) => Object.assign(Error(message,{cause}),{code,blocked:true});
const starting = (message,code,cause) => Object.assign(blocked(message,code,cause),{starting:true});

async function probeModelProxy(config,signal,product) {
    let portRecord;
    try { portRecord = await readFile(product.modelProxyPortFile,'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw starting('本机模型代理端口记录尚未发布','MODEL_PROXY_PORT_UNAVAILABLE',error);
    }
    const port = Number(portRecord.trim());
    if (!Number.isInteger(port) || port<1 || port>65535) {
      throw starting('模型代理端口尚未发布','MODEL_PROXY_PORT_UNAVAILABLE');
    }
    const owners = await lookupTcpListenerPids(port, signal, { addresses: ['127.0.0.1'], electronTree: Boolean(product.desktopRuntime) });
    if (owners.length !== 1) throw starting('本机模型代理端口 ' + port + ' 未发布唯一监听进程', 'MODEL_PROXY_LISTENER_UNAVAILABLE');
    const [pid] = owners;
    let exePath;
    try {
      exePath = await lookupProcessExecutable(pid, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw starting('本机模型代理端口 ' + port + ' 进程信息暂不可读', 'MODEL_PROXY_LISTENER_UNAVAILABLE', error);
    }
    if (!exePath) throw starting('本机模型代理端口 ' + port + ' 未发布唯一监听进程', 'MODEL_PROXY_LISTENER_UNAVAILABLE');
    const exe = await realpath(exePath);
    const rel = path.relative(await realpath(config.clientRoot), exe);
    if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..' || !isElectronExecutable(exe) ||
        (product.desktopRuntime && pid !== product.desktopRuntime.pid)) {
      throw blocked('模型代理的监听进程与当前测试窗口不匹配', 'MODEL_PROXY_OWNER_MISMATCH');
    }
    const origin='http://127.0.0.1:'+port;
    const timeout=AbortSignal.timeout(5000);
    let r;
    try { r=await fetch(origin+'/p/health',{redirect:'error',signal:AbortSignal.any([signal,timeout])}); }
    catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted || ['ECONNREFUSED','ECONNRESET','UND_ERR_SOCKET'].includes(error.cause?.code)) {
        throw starting('本机模型代理健康检查暂未响应','MODEL_PROXY_UNREADY',error);
      }
      throw error;
    }
    if (r.status >= 500) throw starting('本机模型代理健康检查 HTTP '+r.status,'MODEL_PROXY_UNREADY');
    if (!r.ok) throw blocked('本机模型代理健康检查 HTTP '+r.status,'MODEL_PROXY_UNREADY');
    const health=await r.json();
    if (!health.ok || !health.providers?.includes('mw-auto')) throw starting('内置 mw-auto 模型尚未就绪','MODEL_PROXY_UNREADY');
    return {origin,baseURL:origin+'/p/mw-auto',providerID:'mw-auto',modelID:'auto'};
}

export async function resolveModelProxy(config,signal,product,{inspect=inspectProduct}={}) {
  signal?.throwIfAborted();
  try {
    if (!product || (!product.modelProxyPortFile && product.runtimeBindingTransient)) {
      product = await inspect(config,{signal});
    }
    if (!product.modelProxyPortFile) {
      throw blocked(product.runtimeBindingError ?? '无法推导当前客户端的模型代理路径','MODEL_PROXY_RUNTIME_UNBOUND');
    }
    const timeout=AbortSignal.timeout(10000);
    const startup=signal?AbortSignal.any([signal,timeout]):timeout;
    let lastError;
    while (!startup.aborted) {
      try { return await probeModelProxy(config,startup,product); }
      catch (error) {
        signal?.throwIfAborted();
        if (timeout.aborted) break;
        if (!error.starting) throw error;
        lastError=error;
      }
      try { await sleep(300,undefined,{signal:startup}); }
      catch (error) { if(!startup.aborted)throw error; }
    }
    signal?.throwIfAborted();
    throw lastError ?? blocked('等待已绑定客户端的模型代理就绪超时','MODEL_PROXY_UNREADY');
  } catch (error) {
    signal?.throwIfAborted();
    if (error.blocked) throw error;
    throw blocked('无法确认当前客户端的本机模型代理就绪','MODEL_PROXY_UNAVAILABLE',error);
  }
}
