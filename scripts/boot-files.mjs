// BOOT-02. Compare a 7z test, real extraction, and identical Python payloads on fresh local targets.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const [client,archives,out]=process.argv.slice(2).map(x=>path.resolve(x));
const archive=path.join(archives,'sidecar-archives','python.7z');
const exe=path.join(client,'apps/desktop/resources/7z/7zr.exe');
const base=fs.realpathSync(os.tmpdir());
const results={sha256:createHash('sha256').update(fs.readFileSync(archive)).digest('hex'),samples:[]};
fs.mkdirSync(out);
const dirs=[],files=[];
function load(root,relative=''){
  for (const entry of fs.readdirSync(path.join(root,relative),{withFileTypes:true})){
    const rel=path.join(relative,entry.name);
    if(entry.isDirectory()){dirs.push(rel);load(root,rel)}
    else if(entry.isFile())files.push([rel,fs.readFileSync(path.join(root,rel))]);
    else throw Error('Unexpected link or device in Python fixture');
  }
}
function run(mode,round){
  const tmp=fs.mkdtempSync(path.join(base,'mw-boot-files-'));
  const stamp=process.cpuUsage(),start=performance.now(),at=new Date().toISOString();
  let detail={};
  try{
    if(mode==='test'||mode==='extract'){
      const action=mode==='test'?['t',archive]:['x',archive,'-o'+tmp,'-y'];
      const r=spawnSync(exe,action,{windowsHide:true,encoding:'utf8',timeout:120000});
      if(r.status!==0||!r.stdout.includes('Everything is Ok'))throw Error(r.stderr||r.error||'Invalid archive');
      detail.summary=r.stdout.trim().split(/\r?\n/).slice(-4);
    }else if(mode==='single'){
      const fd=fs.openSync(path.join(tmp,'combined.bin'),'wx');
      try{for(const [,b] of files)fs.writeFileSync(fd,b)}finally{fs.closeSync(fd)}
    }else{
      for(const dir of dirs)fs.mkdirSync(path.join(tmp,dir));
      detail.createDirectoriesMs=Math.round((performance.now()-start)*10)/10;
      for(const [file,b] of files)fs.writeFileSync(path.join(tmp,file),mode==='empty'?'':b,{flag:'wx'});
    }
    const ms=Number((performance.now()-start).toFixed(1)),cpu=process.cpuUsage(stamp);
    if(mode==='extract'&&!files.length){
      load(tmp);
      results.counts={files:files.length,dirs:dirs.length,bytes:files.reduce((s,[,b])=>s+b.length,0)};
      if(!files.length||!results.counts.bytes)throw Error('Empty payload');
    }
    if(mode==='single'&&fs.statSync(path.join(tmp,'combined.bin')).size!==results.counts.bytes)throw Error('Truncated');
    if(['empty','split'].includes(mode)){
      let total=0;
      for(const [rel,bytes] of files){
        const n=fs.statSync(path.join(tmp,rel)).size;
        if(n!==(mode==='empty'?0:bytes.length))throw Error('Size mismatch');
        total+=n;
      }
      detail.validatedFiles=files.length;detail.bytes=total;
      detail.driverCpuMs=Math.round((cpu.user+cpu.system)/100)/10;
    }
    results.samples.push({round,at,mode,ms,...detail});
    fs.writeFileSync(path.join(out,'files.json'),JSON.stringify(results,null,2));
    console.log(round,mode,ms);
  }finally{
    const actual=fs.realpathSync(tmp);
    if(actual===tmp&&path.dirname(actual)===base&&path.basename(actual).startsWith('mw-boot-files-'))
      fs.rmSync(actual,{recursive:true,maxRetries:3,retryDelay:250});
  }
}
const schedules=[['test','extract','single','empty','split'],['split','empty','single','extract','test'],['empty','test','single','split','extract']];
for(const [i,order] of schedules.entries())for(const mode of order)run(mode,i+1);

