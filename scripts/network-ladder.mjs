// Only the dedicated QA profile created by start-network-qa.mjs may be used.
// Usage: node scripts/network-ladder.mjs <dir> seed|observe|burst <historical-QA-count>
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectProduct } from '../src/product.mjs';
import { connectSocket, evaluate, loopbackUrl } from '../src/lib-cdp.mjs';
import { serverApi, sameServerBinding } from '../src/dev-client.mjs';
import { createNetworkTimeline } from '../src/network-timeline.mjs';

const [folder,mode,level]=process.argv.slice(2);
const size=Number(level);
if(!['seed','observe','burst'].includes(mode)||![0,10,30,60].includes(size)||mode==='burst'&&size!==60)
  throw Error('seed|observe 0|10|30|60, burst 60');
const dir=await fs.realpath(folder);
const q=JSON.parse(await fs.readFile(path.join(dir,'instance.json'),'utf8'));
// Real registrations are serial and independently bounded by the service deadline.
// A slow large tier must not expire halfway through a valid sequence of 201s.
const signal=AbortSignal.timeout(mode==='seed'?Math.max(360000,60000+size*18000):360000);
const root=await fs.realpath(q.electronUserData);
const product=await inspectProduct(q,{signal});
if(!product.desktopRuntime||product.desktopRuntime.pid!==q.pid||
   path.relative(root,await fs.realpath(product.desktopRuntime.userDataDir))||
   path.relative(await fs.realpath(os.tmpdir()),path.dirname(root))||!path.basename(root).startsWith('mw-eval-ladder-'))
  throw Error('QA profile/PID mismatch');
const cdp=loopbackUrl(q.cdpUrl);
const pages=await (await fetch(new URL('/json/list',cdp),{redirect:'error',signal:AbortSignal.timeout(3000)})).json();
const tabs=pages.filter(t=>t.type==='page' && t.url.startsWith(q.rendererOrigin+'/') && !t.url.includes('overlay.html'));
if(tabs.length!==1)throw Error('QA application window unavailable or ambiguous');
let timeline, lastWave=0,expectedOrigin;
const client=await connectSocket(tabs[0].webSocketDebuggerUrl,(method,p)=>{
  timeline?.observe(method,p);
  if(mode==='burst'&&method==='Network.requestWillBeSent'&&p.request.method==='GET'&&
    p.request.url.startsWith(expectedOrigin+'/workspace/')&&p.request.url.includes('/deliverables-summary'))
    lastWave=Date.now();
},signal);
const evaluateHere=(fn,...args)=>evaluate(client,'('+fn.toString()+')(...'+JSON.stringify(args)+')',{signal,timeoutMs:18000,awaitPromise:true});
const inventory=async api=>{
  const x=await api.request('GET','/workspaces');
  const items=x.items??x.workspaces;
  if(!Array.isArray(items)||items.filter(w=>w.isDefault).length!==1)throw Error('Unexpected workspace inventory');
  const qa=items.filter(w=>!w.isDefault);
  for(const w of qa){
    const rel=path.relative(dir,w.path);
    if(!w.name?.startsWith('QA ')||!rel||rel.startsWith('..')||path.isAbsolute(rel)||w.workspaceType==='remote')throw Error('Non-QA workspace present');
  }
  return qa;
};
const observeWindow=()=>evaluateHere(()=>({hidden:document.hidden,login:location.hash.startsWith('#/login'),
    active:localStorage.getItem('openwork.react.activeWorkspace'),stop:!!document.querySelector('button[aria-label="停止"]'),
    draft:!!document.querySelector('[contenteditable=true][data-lexical-editor=true]')?.innerText.trim()}));
try{
  const api=await serverApi(client,signal,8000);
  const state=await observeWindow();
  if(state.login||state.hidden||state.stop||state.draft)throw Error('QA window not idle and visible '+JSON.stringify(state));
  let qa=await inventory(api);
  if(mode==='seed'){
    if(qa.length>size)throw Error('Will not remove any workspace');
    const original=qa.length;
    const hist=path.join(dir,'history');
    await fs.mkdir(hist,{recursive:true});
    if(await fs.realpath(hist)!==hist)throw Error('history path is not canonical');
    for(let i=qa.length;i<size;i++){
      const name='QA History '+String(i+1).padStart(2,'0');
      const folderPath=path.join(hist,'ws-'+(i+1));
      await fs.mkdir(folderPath);
      const current=await serverApi(client,signal,8000);
      if(!sameServerBinding(api,current))throw Error('QA binding changed');
      await current.request('POST','/workspaces/local',{name,folderPath});
    }
    qa=await inventory(api);
    if(qa.length!==size)throw Error('Workspace registration count mismatch');
    const ids=qa.map(w=>w.id);
    for(let attempt=0;attempt<60;attempt++){
      const ready=await evaluateHere(async ids=>{
        const a=await window.__MOBILEWORK_ELECTRON__.invokeDesktop('mobileworkServerInfo').catch(e=>/not implemented/i.test(String(e?.diagnosticMessage||e?.message||''))?window.__MOBILEWORK_ELECTRON__.invokeDesktop('openworkServerInfo'):Promise.reject(e));
        return ids.every(id=>a.lease?.workspaces?.some(w=>w.id===id));
      },ids);
      if(ready)break;
      if(attempt===59)throw Error('Unpublished workspaces');
      await delay(500);
    }
    const evidence={at:new Date(),original,added:size-original,historical:size,ids};
    await fs.writeFile(path.join(dir,'history-'+size+'.json'),JSON.stringify(evidence,null,2));
    console.log('Registered',size,'previous',original,'added',size-original);
    await delay(7500);
  }else{
    const target=qa.find(w=>w.id===state.active);
    if(!target||qa.length!==size+1)throw Error('Expected current QA plus '+size+' histories, found '+qa.length);
    const dest=path.join(dir,mode==='burst'?'burst':'probe'+size);
    await fs.mkdir(dest);
    timeline=createNetworkTimeline({dir:dest});
    expectedOrigin=api.origin;
    await client.send('Network.enable',{}, {signal});
    if(mode==='burst'){
      // Hold the registered population fixed. Alternate increasing and decreasing
      // load, and avoid overlapping the app's natural polls or a warm CORS cache.
      const ids=qa.filter(w=>w.id!==target.id).map(w=>w.id).sort();
      const order=[0,60,10,30,30,10,60,0];
      const start=Date.now();
      for(const n of order){
        const pause=Date.now();
        while(!lastWave||Date.now()-lastWave<6200){
          if(Date.now()-pause>38000)throw Error('No quiet window following natural summary poll');
          await delay(100);
        }
        const scheduled=Date.now()+300;
        const [renderer,direct]=await Promise.all([
          evaluateHere(async(expected,origin,ids,scheduled)=>{
            const b=await window.__MOBILEWORK_ELECTRON__.invokeDesktop('mobileworkServerInfo').catch(e=>/not implemented/i.test(String(e?.diagnosticMessage||e?.message||''))?window.__MOBILEWORK_ELECTRON__.invokeDesktop('openworkServerInfo'):Promise.reject(e));
            if(document.hidden||new URL(b.baseUrl).origin!==origin||localStorage.getItem('openwork.react.activeWorkspace')!==expected||
              document.querySelector('button[aria-label="停止"]')||!ids.every(id=>b.lease?.workspaces?.some(w=>w.id===id)))
              return {changed:true};
            const headers={Authorization:'Bearer '+(b.ownerToken||b.clientToken),'X-MW-Registry-Epoch':b.lease.registryEpoch};
            const read=async route=>{
              const at=Date.now(),tick=performance.now();
              try{
                const res=await fetch(origin+route,{headers,signal:AbortSignal.timeout(12000),redirect:'error'});
                const ms=performance.now()-tick;
                await res.arrayBuffer();
                return {at,ms,status:res.status};
              }catch(e){return {at,ms:performance.now()-tick,error:e.name};}
            };
            await new Promise(resolve=>setTimeout(resolve,Math.max(0,scheduled-Date.now())));
            const start=Date.now();
            const work=ids.map(id=>read('/workspace/'+encodeURIComponent(id)+'/deliverables-summary'));
            await new Promise(resolve=>setTimeout(resolve,Math.max(0,start+25-Date.now())));
            const sentinel=await read('/workspaces');
            const summaries=await Promise.all(work);
            return {start,sentinel,success:summaries.filter(r=>r.status===200).length,end:Date.now()};
          },target.id,api.origin,ids.slice(0,n),scheduled),
          (async()=>{
            await delay(Math.max(0,scheduled+25-Date.now()));
            const at=Date.now(),t=performance.now();
            try{
              const r=await api.request('GET','/workspaces');
              return {at,ms:performance.now()-t,count:(r.items??r.workspaces).length};
            }catch(e){return {at,ms:performance.now()-t,error:e.name};}
          })()
        ]);
        if(renderer.changed)throw Error('QA window or lease changed');
        await fs.appendFile(path.join(dest,'pairs.ndjson'),JSON.stringify({n,scheduled,renderer,direct})+'\n');
        console.log('Summary burst',n,renderer.success,'browser',renderer.sentinel.ms,'direct',direct.ms);
        lastWave=Math.max(lastWave,Date.now());
      }
      await delay(500);
      const stats=await timeline.close();
      await fs.writeFile(path.join(dest,'interval.json'),JSON.stringify({start,end:Date.now(),order,stats},null,2));
    }else{
    const pairs=[],start=Date.now(),period=1000,seconds=46;
    // Sequential pairs, one in-flight maximum per channel. The renderer and Node
    // issue the same read independently; neither uses the other connection pool.
    for(let i=0;i<seconds;i++){
      const due=start+i*period;
      if(due<Date.now()-period/2)continue;
      await delay(Math.max(0,due-Date.now()));
      const started=Date.now();
      const [browser,direct]=await Promise.all([
        evaluateHere(async (expected,origin)=>{
          const b=await window.__MOBILEWORK_ELECTRON__.invokeDesktop('mobileworkServerInfo').catch(e=>/not implemented/i.test(String(e?.diagnosticMessage||e?.message||''))?window.__MOBILEWORK_ELECTRON__.invokeDesktop('openworkServerInfo'):Promise.reject(e));
          if(document.hidden||new URL(b.baseUrl).origin!==origin||localStorage.getItem('openwork.react.activeWorkspace')!==expected||
            !b.lease?.workspaces?.some(w=>w.id===expected))return {changed:true};
          const headers={Authorization:'Bearer '+(b.ownerToken||b.clientToken),'X-MW-Registry-Epoch':b.lease.registryEpoch};
          const at=Date.now(),tick=performance.now();
          try{
            const response=await fetch(origin+'/workspaces',{headers,signal:AbortSignal.timeout(12000),redirect:'error'});
            const ms=performance.now()-tick;
            await response.arrayBuffer();
            return {at,ms,status:response.status};
          }catch(e){return {at,ms:performance.now()-tick,error:e.name};}
        },target.id,api.origin),
        (async()=>{const t=performance.now();try{
          const r=await api.request('GET','/workspaces');
          return {ms:performance.now()-t,count:(r.items??r.workspaces).length};
        }catch(e){return {ms:performance.now()-t,error:e.name};}})()
      ]);
      if(browser.changed)throw Error('QA target changed or hidden');
      pairs.push({i,started,browser,direct});
      await fs.appendFile(path.join(dest,'pairs.ndjson'),JSON.stringify(pairs.at(-1))+'\n');
    }
    const final=await observeWindow();
    if(final.hidden||final.active!==target.id)throw Error('Window changed');
    const stats=await timeline.close();
    const evidence={start,end:Date.now(),size,pairs:pairs.length,workspaceId:target.id,stats};
    await fs.writeFile(path.join(dest,'interval.json'),JSON.stringify(evidence,null,2));
    console.log('Paired probes',size,pairs.length,'HTTP 200',pairs.filter(p=>p.browser.status===200).length,'CDP',stats.requests);
    }
  }
}finally{client.close();await timeline?.close()}
