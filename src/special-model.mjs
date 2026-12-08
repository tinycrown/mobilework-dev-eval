import path from 'node:path';
import { realpath, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inspectProduct } from './product.mjs';

const exec = promisify(execFile);
const blocked = (message,code,cause) => Object.assign(Error(message,{cause}),{code,blocked:true});

export async function resolveModelProxy(config,signal,product) {
  signal?.throwIfAborted();
  try {
    product ??= await inspectProduct(config,{signal});
    if (!product.modelProxyPortFile) {
      throw blocked(product.runtimeBindingError ?? '无法推导当前客户端的模型代理路径','MODEL_PROXY_RUNTIME_UNBOUND');
    }
    const port = Number((await readFile(product.modelProxyPortFile,'utf8')).trim());
    if (!Number.isInteger(port) || port<1 || port>65535) {
      throw blocked('模型代理端口尚未发布','MODEL_PROXY_PORT_UNAVAILABLE');
    }
    if (process.platform === 'win32') {
      const command = [
        "$ErrorActionPreference='Stop'",
        "$listener=Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -ErrorAction SilentlyContinue -LocalPort " + port,
        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
        "$owners=@($listener | Select-Object -ExpandProperty OwningProcess -Unique)",
        "if($owners.Count -eq 1){[pscustomobject]@{pid=$owners[0];exe=(Get-Process -Id $owners[0]).Path} | ConvertTo-Json -Compress}",
      ].join('\n');
      const {stdout} = await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:15000,signal});
      if (!stdout.trim()) throw blocked('本机模型代理端口 '+port+' 未发布唯一监听进程','MODEL_PROXY_LISTENER_UNAVAILABLE');
      const listener=JSON.parse(stdout);
      const exe = await realpath(listener.exe);
      const rel = path.relative(await realpath(config.clientRoot),exe);
      if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0]==='..' || path.basename(exe).toLowerCase()!=='electron.exe' ||
          (product.desktopRuntime && listener.pid!==product.desktopRuntime.pid)) {
        throw blocked('模型代理的监听进程与当前测试窗口不匹配','MODEL_PROXY_OWNER_MISMATCH');
      }
    }
    const origin='http://127.0.0.1:'+port;
    const timeout=AbortSignal.timeout(5000);
    const r=await fetch(origin+'/p/health',{redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout});
    if(!r.ok)throw blocked('本机模型代理健康检查 HTTP '+r.status,'MODEL_PROXY_UNREADY');
    const health=await r.json();
    if(!health.ok || !health.providers?.includes('mw-auto'))throw blocked('内置 mw-auto 模型尚未就绪','MODEL_PROXY_UNREADY');
    return {origin,baseURL:origin+'/p/mw-auto',providerID:'mw-auto',modelID:'auto'};
  } catch (error) {
    signal?.throwIfAborted();
    if (error.blocked) throw error;
    if (error.code==='ENOENT') throw blocked('本机模型代理端口记录不存在','MODEL_PROXY_PORT_UNAVAILABLE',error);
    throw blocked('无法确认当前客户端的本机模型代理就绪','MODEL_PROXY_UNAVAILABLE',error);
  }
}
