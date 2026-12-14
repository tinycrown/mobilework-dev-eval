// Correlate the local backend's per-session directory with the exact first-send.
// Save only relative path spelling, sequence, role and timing, not session content.
import fs from 'node:fs';
import path from 'node:path';
const qa=fs.realpathSync(process.argv[2]);
const get=p=>JSON.parse(fs.readFileSync(path.join(qa,p)));
const profile=get('instance.json').electronUserData;
if(!path.basename(profile).startsWith('mw-eval-ladder-'))throw Error('Missing QA profile');
const root=path.join(profile,'mobilework-dev-data/home/cmcc/.mobilework_dev/users');
const rows=[];
for(const folder of fs.readdirSync(root)){
  const base=path.join(root,folder,'engine-logs/production/server/sdk');
  if(!fs.existsSync(base))continue;
  for(const f of fs.readdirSync(base).filter(n=>/^backend--.*\.ndjson$/.test(n))){
    for(const line of fs.readFileSync(path.join(base,f),'utf8').split('\n').filter(Boolean)){
      const r=JSON.parse(line);
      if(!['created','creating instance','bootstrapping','request completed','disposing instance'].includes(r.message))continue;
      rows.push({...r,t:Date.parse(r.timestamp),a:r.attributes??{},file:f});
    }
  }
}
const data=get('evidence.json');
const out=[];
for(const s of data){
  const m=s.metrics;
  const hits=rows.filter(r=>r.service==='session'&&r.message==='created'&&r.a.id===m.sessionId);
  const requests=s.currentWorkspace.filter(x=>x.method==='POST'&&x.route.endsWith('/mobilecoder/session'));
  const identity={tag:s.tag,session:m.sessionId};
  if(hits.length!==1||requests.length!==1){out.push({...identity,status:'missing-or-ambiguous'}); continue}
  const created=hits[0],p=requests[0];
  const dir=created.a.directory;
  const rel=path.relative(qa,dir);
  if(!rel||path.isAbsolute(rel)||rel.startsWith('..'))throw Error('Foreign session directory');
  const start=m.clickAt+p.relativeMs,end=start+p.elapsedMs;
  const current=rows.filter(r=>r.run_id===created.run_id&&r.pid===created.pid&&r.t>=start-10&&r.t<=end+10);
  const observations=current.filter(r=>r.a.directory&&path.normalize(r.a.directory)===path.normalize(dir)&&
    ['creating instance','bootstrapping','created','disposing instance'].includes(r.message)).sort((a,b)=>a.t-b.t);
  const calls=current.filter(r=>r.message==='request completed'&&
    ((r.a.path==='/path'&&r.a.method==='GET')||(r.a.path==='/session'&&r.a.method==='POST')));
  const phases=observations.map(r=>{
    const close=calls.filter(c=>Math.abs(c.t-c.a.duration-r.t)<=8);
    return {name:r.message,relativeMs:Math.round(r.t-start),timestamp:r.timestamp,sequence:r.sequence,
      spelling:r.a.directory.includes('\\')?'native':'forward',
      request:r.message==='creating instance'&&close.length===1?{method:close[0].a.method,path:close[0].a.path,
        durationMs:close[0].a.duration,at:close[0].timestamp,sequence:close[0].sequence}:null};
  });
  const createdInstances=phases.filter(t=>t.name==='creating instance');
  const both=createdInstances.length===2&&createdInstances[0].spelling==='forward'&&createdInstances[1].spelling==='native';
  const matches=both&&createdInstances[0].request?.path==='/path'&&createdInstances[1].request?.path==='/session';
  out.push({...identity,status:'matched',pid:created.pid,source:created.file,directory:rel.replaceAll('\\','/'),
    localPostMs:p.serverMs,requestMs:p.elapsedMs,instances:createdInstances.length,dualSpelling:both,
    pairedDurations:matches,phases});
}
fs.writeFileSync(path.join(qa,'engine.json'),JSON.stringify(out,null,2));
console.log(out.length,'samples',out.filter(r=>r.dualSpelling).length,'dual spelling',out.filter(r=>r.pairedDurations).length,'paired');
