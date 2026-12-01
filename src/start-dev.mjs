import { execFileSync, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createConnection } from 'node:net';
import { loadConfig } from './config.mjs';

try {
  const {values}=parseArgs({options:{config:{type:'string'}}});
  const config=await loadConfig(values.config);
  const endpoint=new URL(config.cdpUrl);
  await access(path.join(config.clientRoot,'apps/desktop/scripts/electron-dev.mjs'));
  const occupied=await new Promise(resolve=>{
    const socket=createConnection({host:endpoint.hostname.replace(/^\[|\]$/g,''),port:Number(endpoint.port)});
    const finish=value=>{socket.destroy();resolve(value);};
    socket.setTimeout(1500,()=>finish(false));
    socket.once('connect',()=>finish(true));
    socket.once('error',()=>finish(false));
  });
  if(occupied)throw Error('调试端口已在使用。若已打开目标客户端，可直接双击「一键测试.cmd」。');
  console.log('启动 dev 客户端 '+config.clientRoot+'，调试端口 '+endpoint.port);
  const env={...process.env,MOBILEWORK_DEV_MODE:'1',MOBILEWORK_UNSAFE_REMOTE_DEBUG:'1',MOBILEWORK_ELECTRON_REMOTE_DEBUG_PORT:endpoint.port};
  try { env.MOBILEWORK_GIT_SHA=execFileSync('git',['-C',config.clientRoot,'rev-parse','HEAD'],{ encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','ignore'] }).trim(); } catch { /* Some unpacked dev distributions omit Git metadata. */ }
  if(config.electronUserData)env.MOBILEWORK_ELECTRON_USERDATA=config.electronUserData;
  const win=process.platform==='win32';
  const child=spawn(win?(process.env.ComSpec || 'cmd.exe'):'pnpm',win?['/d','/c','pnpm dev']:['dev'],{cwd:config.clientRoot,env,stdio:'inherit'});
  process.exitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code)=>resolve(code??1));});
} catch(error){console.error(error.message);process.exitCode=1;}
