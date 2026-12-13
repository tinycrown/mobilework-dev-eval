// Run only in an existing development checkout with an already built renderer.
// Pipe only allowlisted request durations from this isolated Electron instance.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { routeMeta } from '../src/network-timeline.mjs';
import { loadConfig } from '../src/config.mjs';
import { loopbackUrl } from '../src/lib-cdp.mjs';

const [dir, rendererUrl, cdpPort, configFile]=process.argv.slice(2);
const out=path.resolve(dir);
const config=await loadConfig(configFile);
const desktop=path.join(config.clientRoot,'apps/desktop');
const req=createRequire(path.join(desktop,'package.json'));
const load=name=>import(pathToFileURL(path.join(desktop,name)));
const renderer=loopbackUrl(rendererUrl);
const port=Number(cdpPort);
if(!Number.isInteger(port)||port<1024||port>65535 || !fs.statSync(out).isDirectory())throw Error('invalid port or output');
for(const file of ['instance.json','runtime.json','server-timing.ndjson','socket-phases.ndjson','stop-tracing']){
  if(fs.existsSync(path.join(out,file)))throw Error('Use a fresh output directory');
}
const probe=createServer();
await new Promise((ok,fail)=>probe.once('error',fail).listen(port,'127.0.0.1',ok));
await new Promise(ok=>probe.close(ok));
const page=await (await fetch(renderer.origin,{redirect:'error',signal:AbortSignal.timeout(4000)})).text();
const entry=page.match(/src="(\/assets\/app-[\w.-]+\.js)"/)?.[1];
if(!entry)throw Error('Use the existing compiled dev preview for this checkout');
const {resolveDevRuntimeEnv}=await load('scripts/dev-runtime-env.mjs');
const {resolveDesktopEnvFile}=req('./scripts/desktop-env-file.cjs');
const {prepareDevPresets}=await load('scripts/preset-channel-paths.mjs');
const mode=resolveDesktopEnvFile(process.env.MOBILEWORK_ENV||'prod',desktop);
const {env:settings}=resolveDevRuntimeEnv({text:fs.readFileSync(mode.path,'utf8'),source:mode.path,envName:mode.env,processEnv:process.env});
const commit=execFileSync('git',['-C',desktop,'rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim();
const proof=fs.openSync(path.join(out,'instance.json'),'wx');
const profile=fs.mkdtempSync(path.join(tmpdir(),'mw-eval-ladder-'));
fs.writeFileSync(path.join(out,'runtime.json'),JSON.stringify({
  clientRoot:config.clientRoot,datasetRoot:config.datasetRoot,outputDir:out,
  cdpUrl:'http://127.0.0.1:'+port,electronUserData:profile,connectTimeoutMs:45000,loginTimeoutMs:45000,
  caseIds:['OPS-C03'],logFiles:[],networkServerLog:'server-timing.ndjson'
},null,2),{flag:'wx'});
const env={...process.env,...settings,MOBILEWORK_DEV_MODE:'1',MOBILEWORK_ENV:mode.env,
 MOBILEWORK_GIT_SHA:commit,MOBILEWORK_UNSAFE_REMOTE_DEBUG:'1',MOBILEWORK_ELECTRON_REMOTE_DEBUG_PORT:String(port),
 MOBILEWORK_ELECTRON_USERDATA:profile,MOBILEWORK_ELECTRON_START_URL:renderer.origin,MOBILEWORK_LOG_FORMAT:'json',
 MOBILEWORK_LOG_REQUESTS:'1',MOBILEWORK_PRESETS_DIR:prepareDevPresets(profile)};
delete env.ELECTRON_RUN_AS_NODE;
// The optional main-process profiler uses a random loopback port for this
// isolated QA process only. Never persist an inspector URL or socket token.
const profileMain=process.argv.slice(6).includes('--profile-main');
const args=profileMain ? ['--inspect=127.0.0.1:0','./electron/main.mjs'] : ['./electron/main.mjs'];
const child=spawn(req('electron'),args,{cwd:desktop,windowsHide:true,env,stdio:['ignore','pipe','pipe']});
fs.writeFileSync(proof,JSON.stringify({pid:child.pid,cdpUrl:'http://127.0.0.1:'+port,rendererOrigin:renderer.origin,
 rendererBundle:entry,clientRoot:config.clientRoot,mode:mode.env,commit,electronUserData:profile,started:new Date()},null,2));
fs.closeSync(proof);
const log=fs.createWriteStream(path.join(out,'server-timing.ndjson'),{flags:'wx'});
log.once('error',e=>console.error('Service timing unavailable',e.code));
child.once('error',e=>console.error('Dedicated client launch failed',e.code));
const sources=[child.stdout,child.stderr];
let total=0,seen=0,inspectorSeen=false;
for(const src of sources)createInterface({input:src}).on('line',line=>{
  total++;
  if(line.length>16384)return;
  if(profileMain && !inspectorSeen && src===child.stderr){
    const found=line.match(/^Debugger listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if(found){
      inspectorSeen=true;
      fs.writeFileSync(path.join(out,'main-profile-port.json'),JSON.stringify({pid:child.pid,port:Number(found[1])}),{flag:'wx'});
    }
  }
  let attrs,time;
  try{const parsed=JSON.parse(line);attrs=parsed?.attributes;time=Number(parsed?.timeUnixNano)/1e6;}catch{}
  if(!attrs?.method){
    const x=line.match(/\b(GET|POST|PUT|OPTIONS|DELETE|PATCH|HEAD) (\/[^\s?]*) (\d{3}) (\d+)ms\b/);
    if(!x)return;
    attrs={method:x[1],path:x[2],status:Number(x[3]),durationMs:Number(x[4])};
  }
  if(!/^(GET|POST|PUT|OPTIONS|DELETE|PATCH|HEAD)$/.test(attrs.method)||!Number.isFinite(attrs.durationMs))return;
  const meta=routeMeta('http://localhost'+attrs.path,attrs.method);
  if(!meta)return;
  log.write(JSON.stringify({observedAt:Date.now(),serverEndMs:Number.isFinite(time)?time:undefined,method:attrs.method,route:meta.route,
    workspaceId:meta.ids.workspaceId,permissionId:meta.ids.permissionId,status:Number(attrs.status),durationMs:attrs.durationMs})+'\n');
  seen++;
});
console.log('QA Electron started',child.pid,entry);
const timer=setInterval(()=>console.log('Output lines',total,'request timings',seen),30000);
// A detached helper may inherit the pipes. Give them a short drain window
// instead of keeping the launcher alive after the dedicated app has exited.
child.once('exit',()=>{
  clearInterval(timer);
  setTimeout(()=>{for(const pipe of sources)pipe.destroy();},2000).unref();
});
child.once('close',code=>{clearInterval(timer);log.end();console.log('QA Electron exited',code,'lines',total,'requests',seen);process.exitCode=code??1;});
