import fs from 'node:fs';
import path from 'node:path';
const dir=fs.realpathSync(process.argv[2]);
const read=p=>JSON.parse(fs.readFileSync(path.join(dir,p),'utf8'));
const matrix=read('boot01/matrix.json'), state=read('marker/results.json'), files=read('boot02/files.json');
const stats=[];
const sameArchives=result=>state.archiveFiles.every(a=>result.archiveFiles.some(b=>a.name===b.name&&a.sha256===b.sha256));
if(!state.archiveFiles.some(a=>a.name==='python'&&a.sha256===files.sha256))throw Error('Archive mismatch');
for(const a of matrix){
  const r=read('boot01/'+a.name+'/results.json');
  if(!sameArchives(r))throw Error('Archive mismatch '+a.name);
  const s=r.pairs[0], procs=a.process.last.filter(p=>p.exe.toLowerCase()==='7zr.exe');
  const python=procs.filter(p=>p.role==='python'), p=python.length===1?python[0]:null;
  const others=s.cold.tasks.filter(t=>t.event==='extract-task'&&t.name!=='python');
  stats.push({name:a.name,group:a.concurrency,cold:a.cold,warm:a.warm,ok:s.cold.ok&&s.warm.ok,
    pytask:s.cold.tasks.find(t=>t.name==='python')?.elapsedMs??null,
    otherMax:Math.max(0,...others.map(t=>t.elapsedMs))||null,pyCpu:p?.cpuMs??null,pyWrites:p?.writes??null,
    pyWriteBytes:p?.writeBytes??null,allCpu:procs.length?procs.reduce((z,item)=>z+item.cpuMs,0):null,
    pyWallLo:p?p.tsMs-p.createdMs:null,misses:a.process.samplingMisses});
}
const markers=state.pairs.map(p=>({cold:p.cold.readyMs,warm:p.warm.readyMs,missing:p.invalidated.readyMs,
  restored:p.restored.readyMs,identicalMarkerBytes:p.markerBefore===p.markerAfter,extracted:p.invalidated.extracted,
  allValid:[p.cold,p.warm,p.invalidated,p.restored].every(t=>t.ok)}));
const summary={stats,markers,files,archiveFiles:state.archiveFiles};
fs.writeFileSync(path.join(dir,'boot-summary.json'),JSON.stringify(summary,null,2));
