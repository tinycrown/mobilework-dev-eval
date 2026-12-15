import { execFileSync, spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkLinuxSandbox } from './linux-sandbox.mjs';
import { loadConfig } from './config.mjs';
import { observeDevOutput } from './dev-service-timing.mjs';

async function portIsOpen(host,port) {
  return new Promise(resolve=>{
    const socket=createConnection({host,port});
    const finish=value=>{socket.destroy();resolve(value);};
    socket.setTimeout(1500,()=>finish(false));
    socket.once('connect',()=>finish(true));
    socket.once('error',()=>finish(false));
  });
}

function childExit(child) {
  return new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('exit',code=>resolve(code??1));
  });
}

const moduleEntry=html=>html.match(/<script\b[^>]*\bsrc="(\/?assets\/[\w.-]+\.js)"/)?.[1];

async function waitForCompiledRenderer(origin,expectedEntry,signal) {
  while(!signal.aborted){
    try{
      const response=await fetch(origin,{signal:AbortSignal.any([signal,AbortSignal.timeout(1500)])});
      if(response.ok){
        const html=await response.text();
        if(moduleEntry(html)===expectedEntry){
          const asset=await fetch(new URL(expectedEntry,origin),{method:'HEAD',signal:AbortSignal.any([signal,AbortSignal.timeout(1500)])});
          if(asset.ok && asset.headers.get('content-type')?.includes('javascript'))return;
        }
      }else await response.body?.cancel();
    }catch(error){signal.throwIfAborted();if(!(error instanceof TypeError) && error.name!=='TimeoutError')throw error;}
    await sleep(300,undefined,{signal});
  }
  signal.throwIfAborted();
}

let preview,previewExit,compiledRoot,devChild;
const onSignal=()=>{
  if(devChild && devChild.exitCode===null && devChild.signalCode===null)devChild.kill();
  if(preview && preview.exitCode===null && preview.signalCode===null)preview.kill();
};
process.once('SIGINT',onSignal);
process.once('SIGTERM',onSignal);
try {
  const {values}=parseArgs({options:{config:{type:'string'},'client-root':{type:'string'},'compiled-renderer':{type:'boolean'}}});
  const config=await loadConfig(values.config,values['client-root'] ? {clientRoot:path.resolve(values['client-root'])} : {});
  const endpoint=new URL(config.cdpUrl);
  await access(path.join(config.clientRoot,'apps/desktop/scripts/electron-dev.mjs'));
  const occupied=await portIsOpen(endpoint.hostname.replace(/^\[|\]$/g,''),Number(endpoint.port));
  if(occupied)throw Error('调试端口已在使用。若已打开目标客户端，请用 node src/main.mjs --probe 核对运行实例。');
  const env={...process.env,MOBILEWORK_DEV_MODE:'1',MOBILEWORK_UNSAFE_REMOTE_DEBUG:'1',MOBILEWORK_ELECTRON_REMOTE_DEBUG_PORT:endpoint.port};
  if (process.platform==='linux') {
    const target = await checkLinuxSandbox(config.clientRoot,env);
    env.MOBILEWORK_ENV=target.mode;
    env.MOBILEWORK_SANDBOX_EDITION=target.edition;
    console.log('[预检] MOBILEWORK_ENV='+target.mode+'，'+target.service+' active，127.0.0.1:'+target.port+' 可连接。gRPC 就绪由 Coder 启动时确认。');
  }
  const bun = process.platform === 'win32' ? 'bun.exe' : 'bun';
  try {
    execFileSync(bun, ['--version'], { env, windowsHide: true, stdio: 'ignore' });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const bundled = path.join(config.clientRoot, 'apps/desktop/resources/sidecars', bun);
    try { await access(bundled); }
    catch { throw Error('启动测试客户端需要 Bun，PATH 和产品的 sidecars 目录均未找到 ' + bun); }
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = [path.dirname(bundled), env[pathKey]].filter(Boolean).join(path.delimiter);
  }
  try { env.MOBILEWORK_GIT_SHA=execFileSync('git',['-C',config.clientRoot,'rev-parse','HEAD'],{ encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','ignore'] }).trim(); } catch { /* Some unpacked dev distributions omit Git metadata. */ }
  if(config.electronUserData)env.MOBILEWORK_ELECTRON_USERDATA=config.electronUserData;
  if(values['compiled-renderer']){
    if(env.MOBILEWORK_ELECTRON_START_URL?.trim())throw Error('--compiled-renderer 自行启动前端，请清除 MOBILEWORK_ELECTRON_START_URL');
    const port=Number(env.PORT || '5173');
    if(!Number.isInteger(port)||port<1||port>65535 || port===Number(endpoint.port))throw Error('前端 PORT 必须是与调试端口不同的有效端口');
    if(await portIsOpen('127.0.0.1',port))throw Error('前端端口已被占用，请为编译前端设置可用的 PORT');
    const appRoot=path.join(config.clientRoot,'apps/app');
    const productRequire=createRequire(path.join(appRoot,'package.json'));
    const {resolveDesktopEnvFile}=productRequire('../desktop/scripts/desktop-env-file.cjs');
    const {env:mode}=resolveDesktopEnvFile(env.MOBILEWORK_ENV);
    if(mode==='mock')throw Error('--compiled-renderer 支持 prod 和 uat，mock 环境请使用现有启动方式');
    env.MOBILEWORK_ENV=mode;
    const vite=path.join(path.dirname(productRequire.resolve('vite/package.json')),'bin','vite.js');
    compiledRoot=await mkdtemp(path.join(tmpdir(),'mobilework-eval-renderer-'));
    const built=path.join(compiledRoot,'dist');
    const previewConfig=path.join(compiledRoot,'preview.mjs');
    // The application's dev proxy also matches /assets, which belong to this bundle.
    await writeFile(previewConfig,'export default { preview: { proxy: {} } };\n');
    const options={cwd:appRoot,env,stdio:'inherit'};
    console.log('构建 '+mode+' 渲染端供桌面验收');
    const build=spawn(process.execPath,[vite,'build','--mode',mode,'--outDir',built],{...options,env:{...env,NODE_ENV:'production'}});
    if(await childExit(build))throw Error('测试渲染端构建失败');
    const entry=moduleEntry(await readFile(path.join(built,'index.html'),'utf8'));
    if(!entry)throw Error('构建结果缺少渲染端入口');
    // 固定使用可探测的 IPv4 回环监听，桌面继续使用原 localhost 来源。
    preview=spawn(process.execPath,[vite,'preview','--config',previewConfig,'--host','127.0.0.1','--strictPort','--port',String(port),'--outDir',built],options);
    previewExit=childExit(preview);
    env.MOBILEWORK_ELECTRON_START_URL='http://localhost:'+port;
    await Promise.race([
      waitForCompiledRenderer('http://127.0.0.1:'+port,entry,AbortSignal.timeout(15000)),
      previewExit.then(code=>{throw Error('测试前端服务提前退出 '+code);}),
    ]);
  }
  console.log('启动 dev 客户端 '+config.clientRoot+'，调试端口 '+endpoint.port);
  const win=process.platform==='win32';
  const record=config.captureFirstSend!==false&&!config.networkServerLog;
  if(record)Object.assign(env,{MOBILEWORK_LOG_FORMAT:'json',MOBILEWORK_LOG_REQUESTS:'1'});
  const child=spawn(win?(process.env.ComSpec || 'cmd.exe'):'pnpm',win?['/d','/c','pnpm dev']:['dev'],
    {cwd:config.clientRoot,env,stdio:record?['inherit','pipe','pipe']:'inherit'});
  devChild=child;
  if(record)observeDevOutput(child,config);
  process.exitCode=await childExit(child);
} catch(error){console.error(error.message);process.exitCode=1;}
finally{
  process.removeListener('SIGINT',onSignal);
  process.removeListener('SIGTERM',onSignal);
  if(preview){
    if(preview.exitCode===null && preview.signalCode===null)preview.kill();
    await previewExit?.catch(()=>{});
  }
  if(compiledRoot)await rm(compiledRoot,{recursive:true,force:true,maxRetries:3}).catch(error=>{
    console.warn('未能清理本轮的前端构建目录 '+compiledRoot+' '+error.code);
  });
}
