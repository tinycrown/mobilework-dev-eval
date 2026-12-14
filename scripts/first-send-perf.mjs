// Run against a dedicated start-network-qa profile only. No app code or persistent settings changed.
// node scripts/first-send-perf.mjs <qa-dir> 0|10|30|60 [run-label]
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { inspectProduct } from '../src/product.mjs';
import { connectSocket, evaluate, loopbackUrl } from '../src/lib-cdp.mjs';
import { serverApi } from '../src/dev-client.mjs';
import { summarizeFirstSend } from '../src/first-send-metrics.mjs';

import {install} from '../src/first-send-overlay.mjs';
const [folder,tier,label='qa'+tier]=process.argv.slice(2);
if(!['0','10','30','60'].includes(tier)||!/^qa[\w-]{1,40}$/.test(label)) throw Error('Invalid level / label');
const dir=await fs.realpath(folder);
const read=async f=>JSON.parse(await fs.readFile(path.join(dir,f),'utf8'));
const q=await read('instance.json'),config=await read('runtime.json');
const signal=AbortSignal.timeout(900000);
const root=await fs.realpath(q.electronUserData);
const binding=(await inspectProduct(q,{signal})).desktopRuntime;
if (binding?.pid!==q.pid||path.relative(root,await fs.realpath(binding.userDataDir))||
    path.relative(root,await fs.realpath(config.electronUserData))||config.cdpUrl!==q.cdpUrl||
    path.relative(await fs.realpath(os.tmpdir()),path.dirname(root))||!path.basename(root).startsWith('mw-eval-ladder-'))
  throw Error('QA profile/PID mismatch');
const pages=await (await fetch(new URL('/json/list',loopbackUrl(q.cdpUrl)),{redirect:'error',signal:AbortSignal.timeout(3000)})).json();
const tabs=pages.filter(t=>t.type==='page'&&t.url.startsWith(q.rendererOrigin+'/')&&!t.url.includes('overlay.html'));
if(tabs.length!==1)throw Error('Missing or ambiguous application tab');
const client=await connectSocket(tabs[0].webSocketDebuggerUrl,()=>{},signal);
const key='__qa_'+randomUUID();
const dest=path.join(dir,label);
let installed=false;
try {
  const api=await serverApi(client,signal,8000);
  const x=await api.request('GET','/workspaces');
  const history=(x.items??x.workspaces).filter(w=>!w.isDefault);
  if(history.length!==Number(tier)||history.some(w=>{
    const rel=path.relative(dir,w.path);
    return !w.name?.startsWith('QA ')||!rel||rel.startsWith('..')||path.isAbsolute(rel)||w.workspaceType==='remote';
  }))throw Error('Wrong tier or foreign workspace');
  await fs.mkdir(dest);
  installed=await evaluate(client,'('+install.toString()+')('+JSON.stringify(key)+')',{signal,timeoutMs:5000});
  if (!installed) throw Error('Missing observer');
  process.exitCode=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['src/main.mjs','--case','SES-02','--config',path.join(dir,'runtime.json'),
      '--output',dest,'--perf','--perf-interval','1000'],{
      cwd:fileURLToPath(new URL('../',import.meta.url)),stdio:'inherit',windowsHide:true});
    child.once('error',reject);
    child.once('exit',code=>resolve(code??1));
  });
} finally {
  try {
    if(installed){
      const events=await evaluate(client,'window['+JSON.stringify(key)+']()',{timeoutMs:10000,signal:AbortSignal.timeout(12000)});
      const evidence={tier:Number(tier),pid:q.pid,bundle:q.rendererBundle,events};
      await fs.writeFile(path.join(dest,'overlay.json'),JSON.stringify(evidence,null,2));
      const entries=await fs.readdir(dest,{withFileTypes:true});
      const runs=entries.filter(e=>e.isDirectory());
      if(runs.length!==1)throw Error('Expected one run in the fresh output directory');
      const row=await read(path.join(label,runs[0].name,'cases','SES-02','result.json'));
      const metrics=summarizeFirstSend(events,row.turns?.[0]);
      await fs.writeFile(path.join(dest,'first-send.json'),JSON.stringify(metrics,null,2));
      console.log('First send',JSON.stringify(metrics));
      if(metrics.status!=='observed' && !process.exitCode)process.exitCode=2;
    }
  } finally {client.close()}
}
