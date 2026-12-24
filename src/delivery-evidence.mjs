import path from 'node:path';
import {lstat,realpath} from 'node:fs/promises';
import {sha256File} from './hash.mjs';

const normal=p=>p.replaceAll('\\','/');
const relativeName=p=>typeof p==='string' && p && !path.win32.isAbsolute(p) &&
  !p.includes(':') && !normal(p).split('/').some(v=>!v||v==='..'||v==='.');

// No recursive basename search, junctions, or links into other workspaces.
export async function exactFile(root,rel) {
  if(!root || !relativeName(rel))return null;
  const name=path.normalize(normal(rel));
  const file=path.resolve(root,name);
  const stat=await lstat(file).catch(()=>null);
  if(!stat?.isFile())return null;
  const [base,actual]=await Promise.all([realpath(root),realpath(file)]);
  if(path.relative(base,actual)!==name)return null;
  return {file,stat};
}

export function receiptPaths(job,turn) {
  const paths=new Map();
  if(!job.workspace || !turn?.sessionId || !turn.messageID)return paths;
  for(const tool of turn.tools??[]){
    if(tool.name!=='result_file'||!tool.callId||tool.status!=='completed'||
       tool.owner_sessionId!==turn.sessionId||tool.owner_messageID!==turn.messageID)continue;
    let receipt;
    try{receipt=JSON.parse(tool.output)}catch{continue}
    if(receipt?.ok!==true || !Array.isArray(receipt.files))continue;
    for(const entry of receipt.files){
      const file=entry?.deliveryMode==='source'?entry.source:entry?.target;
      if(typeof file!=='string'||!path.isAbsolute(file))continue;
      const key=normal(path.relative(job.workspace,file));
      if(relativeName(key))paths.set(key,tool.callId);
    }
  }
  return paths;
}

export async function snapshotDeliveries(job,turn) {
  const result=[];
  for(const [name,callId] of receiptPaths(job,turn)){
    // Files in output already have a separate inventory.
    if(name.startsWith('output/'))continue;
    const found=await exactFile(job.workspace,name);
    if(found)result.push({name,callId,bytes:found.stat.size,sha256:await sha256File(found.file)});
  }
  return result;
}

export async function findArtifact(job,turns,rel,{absent=false}={}){
  if(!relativeName(rel))return null;
  const protocol=job.generic_driver==='protocol';
  const roots=protocol?[job.workspace,job.output_dir]:[job.output_dir,job.workspace];
  for(const base of roots){
    if(!base)continue;
    const found=await exactFile(base,rel);
    if(found)return found;
    // Do not fall through to another copy if a link or directory occupies the target.
    if(await lstat(path.resolve(base,normal(rel))).catch(()=>null))return null;
  }
  // Preserve exact path contracts for edits, explicit roots and output directories.
  if(!absent && (job.prompt_adjustment?.includes('明确协议题文件基准目录') ||
     job.prompts?.some(s=>s.includes('本题所有相对文件路径均以工作区根目录')) ||
     job.inputs?.some(f=>f.path && path.relative(job.workspace,f.path)===path.normalize(normal(rel))) ||
     (!protocol && job.expected?.oracle?.output!==rel)))return null;
  const hits=new Map();
  for(const turn of turns){
    for(const [name,callId] of receiptPaths(job,turn)){
      const [stamp,...rest]=name.split('/');
      if(!/^\d{4}(?:-\d{2}){5}$/.test(stamp)||rest.join('/')!==normal(rel))continue;
      hits.set(name,{turn,callId});
    }
  }
  if(!absent && hits.size!==1)return null;
  for(const [name,{turn,callId}] of hits){
    const found=await exactFile(job.workspace,name);
    if(!found)continue;
    const sha256=await sha256File(found.file);
    const snapshot=turn.deliveries?.find(f=>f.name===name && f.callId===callId);
    if(!absent && turn.deliveries && (snapshot?.sha256!==sha256 || snapshot.bytes!==found.stat.size))return null;
    return {...found,via:{name,callId,sha256,source:snapshot?'captured':'receipt-rescan'}};
  }
  return null;
}
