import {closeSync,openSync,readSync,lstatSync,fstatSync,writeFileSync} from 'node:fs';
import path from 'node:path';

// Deliberately omit message text, free-form error details, URLs, paths and tokens.
const events = new Set(['endpoint-unresolved','prepare-not-ready','first-send-failed','await-start',
  'await-rekick','await-timeout','await-abort','await-superseded']);
const tags = [
  ['model-readiness',/\[model-readiness\]/i],
  ['route-refresh-failed',/refreshRouteState.*fail/i],
  ['connection-settings',/(?:mobilework|openwork)-server-settings-changed|mobilework:settings:(?:connection-scope|workspace-registry)-changed/],
  ['restart-required',/需要重启软件|restart.required/i],
  ['network-check',/\[network-check\]/i],
  ['instance-preparation',/\[instance-preparation\]/i],
  ['assets-perf',/\[assets-perf\]/i],
  ['sandbox-unready',/MW109050903|本机沙箱尚未就绪/],
];
export function diagnosticFields(text) {
  const kind=tags.find(([,pattern])=>pattern.test(text))?.[0];
  if(!kind)return;
  const fields={kind};
  const time=text.match(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b/)?.[0];
  if(time)fields.at=time;
  const code=text.match(/\bMW\d{9}\b/)?.[0];
  if(code)fields.code=code;
  if(kind==='model-readiness') {
    const event=text.match(/\bevent=([\w-]+)/)?.[1];
    if(events.has(event)) fields.event=event;
    const workspace=text.match(/\bworkspace=(ws_[a-f0-9]{8,32})\b/i)?.[1];
    if(workspace)fields.workspaceId=workspace;
    for(const [,key,value] of text.matchAll(/\b(attempt|maxRetries|retries|kicks|elapsedMs)=(\d{1,9})\b/g))
      fields[key]=Number(value);
    for(const [,key,value] of text.matchAll(/\b(status|reason|purpose)=(ready|not-ready|loading|failed|timeout|unavailable|preparing|endpoint-unresolved|aborted|first-send|background|retry|send|display|error|superseded)\b/g))
      fields[key]=value;
  }
  return fields;
}

// No guessed profile. CDP still works if the dev process cannot be uniquely bound.
export function createClientDiagnostics(runDir,runtime) {
  const rows=[];
  const stats={profileBound:Boolean(runtime?.userDataDir && runtime.pid),sources:{},recorded:0,dropped:0,errors:0,files:[]};
  const dir=stats.profileBound ? path.join(runtime.userDataDir,'logs') : null;
  function info(file) {
    try {
      if(!lstatSync(dir).isDirectory())return null;
      const s=lstatSync(file);
      return s.isFile()?s:null;
    } catch(error) {if(error.code!=='ENOENT')stats.errors++;return null;}
  }
  const inputs=dir?['main.log','renderer.log'].map(source=>{
    const file=path.join(dir,source);
    return {file,source,start:info(file)};
  }):[];
  function capture(source,text,caseId) {
    if(typeof text!=='string')return;
    const data=diagnosticFields(text.slice(0,8192));
    if(!data)return;
    if(rows.length>=12000){stats.dropped++;return;}
    if(source==='cdp'){data.observedAt=new Date().toISOString();data.caseId=caseId;}
    rows.push({...data,source});
    stats.sources[source]=(stats.sources[source]??0)+1;
  }
  function finish() {
    for(const {file,source,start} of inputs) {
      let fd;
      const state={source,available:false};
      stats.files.push(state);
      try {
        const end=info(file);
        if(!end)continue;
        fd=openSync(file,'r');
        const opened=fstatSync(fd);
        if(!opened.isFile()||opened.ino!==end.ino)continue;
        state.available=true;
        state.rotated=!!start&&(start.ino!==end.ino||end.size<start.size);
        const from=state.rotated?0:start?.size??0;
        const offset=Math.max(from,end.size-4*1024*1024);
        state.skippedBytes=offset-from;
        const buf=Buffer.alloc(end.size-offset);
        const n=readSync(fd,buf,0,buf.length,offset);
        for(const line of buf.toString('utf8',0,n).split(/\r?\n/).slice(offset>from?1:0))capture(source,line);
      } catch {stats.errors++;}
      finally {if(fd!==undefined)try{closeSync(fd);}catch{stats.errors++;}}
    }
    if(rows.length)try{
      writeFileSync(path.join(runDir,'client-diagnostics.ndjson'),rows.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600});
      stats.recorded=rows.length;
    }catch{stats.errors++;}
    return stats;
  }
  return {capture,finish};
}
