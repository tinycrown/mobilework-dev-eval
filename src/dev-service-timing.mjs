import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdir,stat} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {projectRoot} from './config.mjs';
import {routeMeta} from './network-timeline.mjs';
import {resolveBoundDesktop} from './product.mjs';

// Only persist allowlisted scalar fields. Never copy the original line, query,
// headers, request body or console output to the evaluator's evidence directory.
export function serviceRecord(line){
  if(line.length>16384||!line.includes('"durationMs"'))return;
  const start=line.indexOf('{');
  if(start<0)return;
  let item;
  try{item=JSON.parse(line.slice(start))}catch{return}
  const a=item?.attributes,end=Number(item?.timeUnixNano)/1e6;
  if(!a||!/^(GET|POST|PUT|OPTIONS|DELETE|PATCH|HEAD)$/.test(a.method)||!Number.isFinite(a.durationMs)||
     a.durationMs<0||!Number.isFinite(end)||end<=0||!String(a.path).startsWith('/')||!/^[1-5]\d\d$/.test(a.status))return;
  const meta=routeMeta('http://localhost'+a.path,a.method);
  if(!meta)return;
  return {observedAt:Date.now(),serverEndMs:end,method:a.method,route:meta.route,
    workspaceId:meta.ids.workspaceId,permissionId:meta.ids.permissionId,status:Number(a.status),durationMs:a.durationMs};
}

export function timingFile(runtime){
  if(!runtime?.creationId||!runtime.pid||!runtime.userDataDir)return;
  const key=createHash('sha256').update(JSON.stringify([runtime.pid,runtime.creationId,runtime.userDataDir])).digest('hex');
  return path.join(projectRoot,'runs','.service-observations',key+'.ndjson');
}

export async function existingTiming(runtime){
  const file=timingFile(runtime);
  if(file&&await stat(file).then(s=>s.isFile(),()=>false))return file;
}

export function observeDevOutput(child,config,resolve=resolveBoundDesktop){
  let log,closed=false,opening=false,attempt=0,bytes=0;
  const pending=[];
  const write=line=>{
    if(log?.destroyed||bytes>=46*1024*1024||log?.writableNeedDrain)return;
    bytes+=Buffer.byteLength(line);
    log.write(line);
  };
  async function begin(){
    opening=true;
    attempt=Date.now();
    try{
      const file=timingFile(await resolve(config,AbortSignal.timeout(16000)));
      if(!file||closed)return;
      await mkdir(path.dirname(file),{recursive:true});
      if(closed)return;
      log=createWriteStream(file,{flags:'wx',mode:0o600});
      log.on('error',()=>console.warn('服务计时文件不可用，本轮保留 CDP 网络指标。'));
      for(const line of pending.splice(0))write(line);
    }catch{ /* An unbound process must not supply client timings. */ }
    finally{opening=false}
  }
  function line(text){
    if(closed)return;
    const record=serviceRecord(text);
    if(!record)return;
    const value=JSON.stringify(record)+'\n';
    if(log)write(value);
    else{
      if(pending.length<512)pending.push(value);
      if(!opening&&Date.now()-attempt>30000)void begin();
    }
  }
  for(const [source,destination] of [[child.stdout,process.stdout],[child.stderr,process.stderr]]){
    source.pipe(destination,{end:false});
    createInterface({input:source}).on('line',line);
  }
  child.once('exit',()=>{
    closed=true;
    log?.end();
    // An inherited stdout pipe must not keep this launcher running.
    child.stdout.destroy();
    child.stderr.destroy();
  });
}
