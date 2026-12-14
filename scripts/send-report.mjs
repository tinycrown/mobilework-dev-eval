// node scripts/send-report.mjs QA_DIR
import fs from 'node:fs';
import path from 'node:path';
import {sendNetwork} from '../src/send-network-evidence.mjs';
import {calibratedPhases} from '../src/send-stage-probe.mjs';
import {summarizeFirstSend} from '../src/first-send-metrics.mjs';
const dir=fs.realpathSync(process.argv[2]);
const read=p=>fs.readFileSync(path.join(dir,p),'utf8');
const nd=p=>read(p).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
const get=p=>JSON.parse(read(p));
const server=nd('server-timing.ndjson');
const all=[];
const sessions=new Set();
for(const name of fs.readdirSync(dir).filter(n=>/^n\d+-r\d+$/.test(n))){
  const prefix=name+'/';
  if(!fs.existsSync(path.join(dir,name,'mainthread.json'))||!fs.existsSync(path.join(dir,name,'samples.json')))continue;
  const samples=get(prefix+'samples.json'),trace=get(prefix+'mainthread.json');
  const timeline=nd(prefix+'network-timeline.ndjson'),sockets=nd(prefix+'socket-phases.ndjson');
  for(const x of samples){
    if(sessions.has(x.sessionId))throw Error('Repeated session in '+x.tag);
    sessions.add(x.sessionId);
    let corrected=false;
    if(x.correctionMs==null&&fs.existsSync(path.join(dir,name,'clock.json'))){
      const clock=get(prefix+'clock.json');
      const req=timeline.find(e=>e.kind==='request'&&e.requestId===x.requestId);
      if(trace.meta.targetPid!==clock.pid||req.timestamp<clock.navigationStart||
         !req.requestId.startsWith(clock.pid+'.'))throw Error('Clock not bound to target');
      const raw=get(prefix+x.tag+'/stage.json'),turn=get(prefix+x.tag+'/result.json').turns[0];
      const c=calibratedPhases(raw,req,clock);
      x.metrics=summarizeFirstSend(c.events,turn);
      x.intervals=c.intervals;
      x.correctionMs=c.correctionMs;
      corrected=Math.abs(c.correctionMs)>1;
      fs.writeFileSync(path.join(dir,name,x.tag,'calibrated.json'),JSON.stringify(c,null,2));
    }
    const row=sendNetwork(x,timeline,trace,sockets,server);
    row.correctionMs=x.correctionMs??null;
    if(corrected){
      row.thread=[];
      for(const q of row.currentWorkspace)delete q.beforeOptionsThreadMs;
      row.threadOmitted='Historical trace focus no longer coincides with corrected time';
    }
    row.source=name;
    all.push(row);
    const pool=row.currentWorkspace.flatMap(r=>[...r.pools,...(r.preflight?.pools??[])]).map(p=>p.waitMs);
    console.log(x.tag, x.metrics.clickTo204Ms,x.metrics.clickToDismissMs,'max pool',pool.length?Math.max(...pool):null,'guard',x.terminal.guard,
      'coverage',new Set(row.thread.map(s=>s.coverageStatus)));
  }
}
if(all.length)fs.writeFileSync(path.join(dir,'evidence.json'),JSON.stringify(all,null,2));
