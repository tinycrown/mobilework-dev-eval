import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { readFile, copyFile, stat, lstat, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const source = name => new URL('./'+name,import.meta.url);
export async function startKernelController({signal,log=()=>{}}={}) {
  if(process.platform!=='win32')return {status:'unsupported'};
  const id='MWWorker'+randomBytes(16).toString('hex');
  const code=(await readFile(source('worker-kernel-controller.ps1'),'utf8'))
    .replace('__PROBE_ID__',id).replace('__PROFILE__',(await readFile(source('worker-kernel.wprp'))).toString('base64'));
  const encoded=Buffer.from(code,'utf16le').toString('base64');
  const launcher="$ErrorActionPreference='Stop';try { $e=Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell/v1.0/powershell.exe'; "+
    "Start-Process -FilePath $e -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile -NonInteractive -EncodedCommand "+encoded+"' }catch{exit 5}";
  const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  let socket,folder,reason,active;
  const saved=new Set(),capture=[];
  const server=createServer(s=>{
    if(socket){s.destroy();return;}
    socket=s;
    s.on('error',()=>reason='pipe-error');
    s.once('close',()=>reason??='pipe-closed');
    createInterface({input:s}).on('line',line=>{
      if(line.startsWith('READY ') && !folder) {
        const p=line.slice(6);
        if(path.isAbsolute(p)&&/^mw24-[a-f0-9]{32}$/.test(path.basename(p)))folder=p;
        else reason='invalid-directory';
      }
      if(/^ERROR /.test(line))reason=line.slice(6,56);
      if(/^STARTED \d+$/.test(line))active=Number(line.slice(8));
      if(/^SAVED \d+$/.test(line)){saved.add(Number(line.slice(6)));active=null;}
    });
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen('\\\\.\\pipe\\'+id,resolve);});
  server.unref();
  const child=spawn(ps,['-NoProfile','-NonInteractive','-Command',launcher],{stdio:'ignore',windowsHide:true});
  child.unref();
  child.once('error',()=>reason='launch-error');
  child.once('close',c=>{reason??=c===5?'elevation-unavailable':'controller-exited';});
  const close=()=>{socket?.end('EXIT\n');server.close();};
  const wait=async (ok,ms,scope)=>{
    const deadline=Date.now()+ms;
    while(!ok()&&!reason&&Date.now()<deadline&&!scope?.aborted)await sleep(60);
    return !!ok();
  };
  log('Windows 内核采集需要系统授权，等待本机确认');
  if(!await wait(()=>folder,90000,signal)){close();return {status:reason??'consent-timeout'};}
  let tail=Promise.resolve();
  return {status:'ready',capture,
    async begin(caseId,scope){
      await tail;
      const item={caseId,status:'starting'};
      capture.push(item);
      if(reason||scope?.aborted||capture.length>12){item.status=reason??'skipped';return;}
      socket.write('BEGIN\n');
      if(!await wait(()=>active,12000,scope)){item.status=reason??'start-timeout';reason??=item.status;close();return;}
      const idx=active;
      Object.assign(item,{index:idx,status:'recording',start:Date.now()});
      tail=(async()=>{
        const onAbort=()=>{if(active===idx)socket.write('END\n');};
        scope?.addEventListener('abort',onAbort,{once:true});
        try {
          if(!await wait(()=>saved.has(idx),120000)) {item.status=reason??'stop-timeout';return;}
          item.savedAt=Date.now();
          item.status='saved';
        } finally {scope?.removeEventListener('abort',onAbort);}
      })().catch(()=>{item.status='save-error';});
    },
    end(){if(active)socket.write('END\n');},
    async finish(){
      try{if(active)socket.write('END\n');await tail;} finally{close();}
      return {status:reason??'finished',folder,capture};
    }
  };
}

// Keep system-wide ETLs private. Only the filtered output goes into the report.
export async function collectKernelFiles(summary,runDir){
  if(!summary?.folder)return summary;
  const to=path.join(runDir,'private-kernel');
  const captures=summary.capture;
  await mkdir(to,{recursive:true});
  for(const item of captures.filter(x=>x.status==='saved')){
    const name='worker-'+item.index+'.etl';
    const file=path.join(summary.folder,name);
    const target=path.join(to,name);
    try {
      const folder=await lstat(summary.folder);
      if(!folder.isDirectory()||folder.isSymbolicLink())throw Error('invalid source');
      const info=await lstat(file);
      if(!info.isFile()||!info.size)throw Error('empty');
      await copyFile(file,target,1);
      if((await stat(target)).size!==info.size)throw Error('incomplete');
      item.file='private-kernel/'+name;
      item.bytes=info.size;
      await unlink(file).catch(()=>{item.tempRetained=true;});
    }catch{item.status='copy-failed';}
  }
  return {capture:captures,status:captures.length&&captures.every(x=>x.file)?'recorded':'partial'};
}
