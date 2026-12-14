// Windows packaged-component benchmark. Input archives must have been built by
// prepare-{resource,sidecar}-archives.mjs. Only temporary test targets are used.
// node scripts/startup-extract-perf.mjs <client-root> <resources-dir> <new-results-dir> [pairs]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const [client,archives,dest,count='1']=process.argv.slice(2);
const desktop=path.join(await fs.realpath(client),'apps','desktop');
const resourcesPath=await fs.realpath(archives);
const out=path.resolve(dest);
const expected=['mobilecoder-plugin-seed','presets','python','node'].sort();
const rounds=Number(count);
const invalidate=process.argv.includes('--invalidate-python');
if(!Number.isInteger(rounds)||rounds<1||rounds>10) throw Error('Expected 1-10 pairs');
if(!process.versions.electron){
  const exe=createRequire(path.join(desktop,'package.json'))('electron');
  const env={...process.env,ELECTRON_RUN_AS_NODE:'1',MOBILEWORK_7Z:path.join(desktop,'resources','7z','7zr.exe')};
  await fs.access(env.MOBILEWORK_7Z);
  const child=spawnSync(exe,[fileURLToPath(import.meta.url),...process.argv.slice(2)],{env,stdio:'inherit',windowsHide:true});
  if(child.error)throw child.error;
  process.exit(child.status??1);
}
const moduleUrl=pathToFileURL(path.join(desktop,'electron','mobilework','components-extraction.mjs'));
const archiveFiles=[];
for(const phase of ['resource-archives','sidecar-archives']){
  const parent=path.join(resourcesPath,phase);
  for(const item of await fs.readdir(parent)){
    if(!item.endsWith('.7z'))continue;
    const raw=await fs.readFile(path.join(parent,item));
    archiveFiles.push({phase,name:item.slice(0,-3),bytes:raw.length,sha256:createHash('sha256').update(raw).digest('hex')});
  }
}
const full=names=>JSON.stringify([...names].sort())===JSON.stringify(expected);
if(!full(archiveFiles.map(a=>a.name)))throw Error('Expected all four real archives');
await fs.mkdir(out);
const evidence={electron:process.versions.electron,node:process.version,resourcesPath,archiveFiles,
  parallel:process.env.MOBILEWORK_COMPONENT_EXTRACTION_PARALLEL??'default',concurrency:process.env.MOBILEWORK_COMPONENT_EXTRACT_CONCURRENCY??'default',
  targetDisk:path.parse(os.tmpdir()).root,pairs:[]};
const save=()=>fs.writeFile(path.join(out,'results.json'),JSON.stringify(evidence,null,2));
async function measure(target,index,kind){
  // Fresh module state is needed so warm extraction checks markers rather than reusing the previous promise.
  const mod=await import(moduleUrl.href+'?perf='+index+kind);
  if(!full(mod.listExpectedComponents({resourcesPath})))throw Error('Incomplete extraction plan');
  const logs=[],tasks=[],phases=[];
  const startedAt=new Date().toISOString();
  const start=performance.now();
  const elapsed=()=>Number((performance.now()-start).toFixed(1));
  mod.setComponentExtractionLogger((level,message)=>{
    const atMs=elapsed();
    logs.push({atMs,level,message});
    for(const line of message.split(/\r?\n/)){
      const parts=line.match(/^(resource-archives|sidecar-archives)(?:-task)? (\{.*\})$/);
      const event=line.match(/(\{"event":"extract-(?:plan|task)".*\})$/);
      if(parts)phases.push({phase:parts[1],...JSON.parse(parts[2])});
      if(event)tasks.push({atMs,...JSON.parse(event[1])});
    }
  });
  const result=await mod.startComponentExtraction(target,{packaged:true,resourcesPath});
  const readyMs=elapsed();
  const matched=phases.filter(p=>p.component);
  const summary=matched.length?matched:phases;
  const extracted=summary.flatMap(p=>p.extracted??[]), skipped=summary.flatMap(p=>p.skipped??[]);
  const ok=result?.worker&&result.ready&&full(result.readyComponents)&&
    (kind==='cold'?full(extracted)&&!skipped.length:
      kind==='marker-missing'?extracted.length===1&&extracted[0]==='python'&&full([...skipped,...extracted]):
        full(skipped)&&!extracted.length);
  const sample={kind,startedAt,readyMs,result,tasks,extracted,skipped,ok};
  await fs.writeFile(path.join(out,index+'-'+kind+'.json'),JSON.stringify({...sample,logs},null,2));
  console.log(index,kind,readyMs,'ms',result?.status,'extracted',extracted,'reused',skipped,'valid',ok);
  return sample;
}
const base=await fs.realpath(os.tmpdir());
for(let i=1;i<=rounds;i++){
  const target=await fs.mkdtemp(path.join(base,'mw-perf-extract-'));
  const pair={index:i};
  evidence.pairs.push(pair);
  try{
    pair.cold=await measure(target,i,'cold');
    if(pair.cold.result?.ready)pair.warm=await measure(target,i,'warm');
    if(invalidate&&pair.warm?.ok){
      const p=path.join(target,'.extract-state','python.done');
      const fingerprint=async()=>createHash('sha256').update(await fs.readFile(p)).digest('hex');
      pair.markerBefore=await fingerprint();
      // Only the throwaway benchmark root, never the user's installed components.
      if(await fs.realpath(target)!==target||path.dirname(await fs.realpath(p))!==path.join(target,'.extract-state'))
        throw Error('Unexpected test directory');
      await fs.rename(p,p+'.test-backup');
      pair.invalidated=await measure(target,i,'marker-missing');
      if(pair.invalidated.result?.ready){
        pair.markerAfter=await fingerprint();
        pair.restored=await measure(target,i,'restored');
      }
    }
    await save();
    if(!pair.cold.ok||!pair.warm?.ok||(invalidate&&(!pair.invalidated?.ok||!pair.restored?.ok))){process.exitCode=1;break}
  } finally {
    const resolved=await fs.realpath(target);
    if(resolved===target && path.dirname(resolved)===base && path.basename(resolved).startsWith('mw-perf-extract-'))
      await fs.rm(resolved,{recursive:true,maxRetries:3,retryDelay:250});
  }
}
