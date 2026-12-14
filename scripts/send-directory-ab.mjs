// Windows diagnostic. Local empty sessions only. No prompts, model calls or product patches.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {resolveBun} from '../src/runtime-tools.mjs';
const [client,dest]=process.argv.slice(2);
if(process.platform!=='win32')throw Error('Windows path semantics required');
const clientRoot=fs.realpathSync(client),out=path.resolve(dest);
const {connect,engineProfile}=await import(pathToFileURL(path.join(clientRoot,'evals/unified/engine-connection.mjs')));
fs.mkdirSync(out);
const dir=path.join(out,'workspaces');
fs.mkdirSync(dir);
const configFile=path.join(out,'isolated.json');
fs.writeFileSync(configFile,JSON.stringify({enabled_providers:[],snapshot:false,permission:{'*':'deny'},
  memory:{auto_recall:false,auto_extract:false,session_memory:false,session_memory_compact:false}}));
const profile=await engineProfile({MW_EVAL_BUN:resolveBun({clientRoot}),MW_EVAL_ENGINE_CONFIG:configFile});
const job={workspace:dir};
const engine=await connect(profile,job,out);
try{
  const output={identity:engine.identity,samples:[]};
  const modes=['mixed','native','forward'];
  const orders=[[0,1,2],[1,2,0],[2,0,1],[2,1,0],[1,0,2],[0,2,1]];
  for(const [round,order] of [[-1,[1]],...orders.entries()]){
    for(const idx of order){
      const mode=modes[idx],base=path.join(dir,'w-'+(round+1)+'-'+idx);
      fs.mkdirSync(base);
      const slash=base.replaceAll('\\','/');
      async function timed(route,workspace){
        job.workspace=workspace;
        const t=performance.now(),at=Date.now();
        const value=await engine.api(route,route==='/session'?{}:undefined,AbortSignal.timeout(20000));
        const ms=Number((performance.now()-t).toFixed(2));
        if(!value.directory||path.relative(base,fs.realpathSync(value.directory)))throw Error('Directory drift');
        return {route,at,ms,requested:workspace===slash?'forward':'native',
          returned:value.directory===slash?'forward':value.directory===base?'native':'other',id:value.id};
      }
      const get=await timed('/path',mode==='native'?base:slash);
      const post=await timed('/session',mode==='forward'?slash:base);
      const repeat=await timed('/session',mode==='forward'?slash:base);
      output.samples.push({round:round+1,mode,warmup:round<0,get,post,repeat});
      fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(output,null,2));
      console.log(round+1,mode,get.ms,post.ms,repeat.ms);
    }
  }
}finally{await engine.close()}
