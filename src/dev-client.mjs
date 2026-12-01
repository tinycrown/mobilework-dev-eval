import path from 'node:path';
import {realpath,writeFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectSocket,evaluate,loopbackUrl} from './lib-cdp.mjs';
import {exerciseDesktopJob} from './dev-turn.mjs';
import {createNetworkObserver,observeEngine} from './dev-observation.mjs';
import {cleanText} from './storage.mjs';

const shellProbe = '({bridge:typeof window.__MOBILEWORK_ELECTRON__?.invokeDesktop==="function",vite:!!document.querySelector("script[src*=\\"/@vite/client\\"]"),origin:location.origin})';
const healthProbe = "(()=>({state:document.readyState,login:location.hash.startsWith('#/login'),editor:!!document.querySelector('[contenteditable=true][data-lexical-editor=true]'),workspace:!!document.querySelector('[data-testid=workspace-section-header]')}))()";
const bridge = (name, fields) => '(async()=>{const b=await window.__MOBILEWORK_ELECTRON__.invokeDesktop('+JSON.stringify(name)+');if(!b)return null;return '+fields+'})()';
const buildProbe = bridge('appBuildInfo','({version:b.version,productVersion:b.productVersion,gitSha:b.gitSha,devMode:b.openworkDevMode})');
const serverProbe = bridge('openworkServerInfo','({running:b.running,baseUrl:b.baseUrl,token:b.ownerToken||b.clientToken,hostToken:b.hostToken,registryEpoch:b.lease?.registryEpoch})');
const deadline = (ms, signal) => AbortSignal.any([signal,AbortSignal.timeout(ms)]);
const blocked = message => Object.assign(Error(message),{blocked:true});

async function connectPage(config, signal, onEvent) {
  const cdp = loopbackUrl(config.cdpUrl);
  const connectSignal = deadline(config.connectTimeoutMs,signal);
  let last='尚未发现 DevTools 监听端口';
  do{
    let client;
    try{
      const res=await fetch(new URL('/json/list',cdp),{signal:deadline(3000,connectSignal),redirect:'error'});
      if(!res.ok)throw Error('CDP HTTP '+res.status);
      const candidates=(await res.json()).filter(t=>{
        if(t.type!=='page'||!t.webSocketDebuggerUrl)return false;
        try { const u=loopbackUrl(t.url);return !u.pathname.includes('overlay.html'); }catch{return false;}
      });
      const qualified=[];
      for(const t of candidates){
        const ws=loopbackUrl(t.webSocketDebuggerUrl,'ws:');
        if(ws.port!==cdp.port || !ws.pathname.startsWith('/devtools/page/'))continue;
        try{
          client=await connectSocket(ws.href,onEvent,connectSignal);
          const probe=await evaluate(client,shellProbe);
          if(!probe?.bridge||probe.origin!==new URL(t.url).origin)continue;
          const build=await evaluate(client,buildProbe,{awaitPromise:true});
          if(!build || !(build.devMode===true||probe.vite===true))continue;
          qualified.push({id:t.id,ws:ws.href,origin:probe.origin,build});
        }finally{client?.close();client=null;}
      }
      if(qualified.length>1)throw blocked('发现多个 MobileWork dev 主窗口，请在指定 CDP 端口保留一个主窗口');
      if(qualified.length===1){
        const target=qualified[0];
        client=await connectSocket(target.ws,onEvent,connectSignal);
        const confirm=await evaluate(client,shellProbe);
        if(confirm?.bridge && confirm.origin===target.origin)return {client,targetInfo:{targetId:target.id,origin:target.origin,build:target.build}};
        throw Error('开发窗口在连接时已变化');
      }
      last='CDP 已就绪，尚未找到有 MobileWork 桥的 dev 主窗口';
    }catch(e){client?.close();if(e.blocked)throw e;last=cleanText(e.message);}
    if(connectSignal.aborted)break;
    try{await sleep(300,undefined,{signal:connectSignal});}catch{break;}
  }while(!connectSignal.aborted);
  signal.throwIfAborted();
  throw blocked('无法连接现有 MobileWork dev 客户端 '+cdp.origin+'。确认客户端使用 dev 调试端口启动。最后观测：'+last);
}

async function awaitLogin(client, signal, info, emit) {
  let published='';
  do{
    signal.throwIfAborted();
    const status=await evaluate(client,healthProbe);
    info.renderer=status;
    if(published!==JSON.stringify(status)){
      published=JSON.stringify(status);emit('DevEval.rendererHealth',status);
    }
    if(status && !status.login && (status.workspace||status.editor))return;
    await sleep(400,undefined,{signal});
  }while(true);
}

async function serverApi(client, signal) {
  const snapshot=await evaluate(client,serverProbe,{awaitPromise:true});
  if(!snapshot?.running||!snapshot.baseUrl||!snapshot.token)throw blocked('桌面桥已连接，本地工作区服务的有效租约尚未就绪');
  const origin=loopbackUrl(snapshot.baseUrl).origin;
  const credentials={Authorization:'Bearer '+snapshot.token};
  if(snapshot.hostToken)credentials['X-OpenWork-Host-Token']=snapshot.hostToken;
  let epoch=snapshot.registryEpoch;
  async function request(method,route,data,requestSignal=signal,retry=true) {
    const u=new URL(route,origin);
    if(u.origin!==origin)throw Error('无效的本地服务路径');
    const headers={...credentials,'Content-Type':'application/json'};
    if(epoch)headers['X-MW-Registry-Epoch']=epoch;
    const r=await fetch(u,{method,headers,signal:deadline(method==='POST'?30000:12000,requestSignal),redirect:'error',
      body:data===undefined?undefined:JSON.stringify(data)});
    let result;try{result=await r.json();}catch{if(r.ok)throw Error('工作区服务返回了非 JSON 数据');}
    if(!r.ok){
      const newEpoch=result?.details?.registryEpoch;
      if(method==='GET'&&retry&&r.status===409&&newEpoch&&newEpoch!==epoch){
        epoch=newEpoch;return request(method,route,data,requestSignal,false);
      }
      const code=result?.causeCode??result?.code;
      throw Object.assign(Error(method+' '+u.pathname+' HTTP '+r.status+(typeof code==='string'?' ('+cleanText(code)+')':'')),{httpStatus:r.status});
    }
    if(route==='/workspaces'&&typeof result?.registryEpoch==='string')epoch=result.registryEpoch;
    return result;
  }
  return {origin,request};
}

async function ownWorkspace(api,folder,runDir,name,signal) {
  const actual=await realpath(folder);
  const rel=path.relative(await realpath(runDir),actual);
  if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('工作区应位于本批输出目录内');
  const find=async()=>{
    const list=await api.request('GET','/workspaces',undefined,signal);
    const items=list.items??list.workspaces;
    if(!Array.isArray(items))throw Error('工作区登记接口缺少列表');
    return items.find(w=>typeof w.path==='string' && path.relative(actual,w.path)==='');
  };
  let ws=await find();
  if(!ws){
    // Registration can succeed before a connection failure. Reconcile before reporting failure.
    try{await api.request('POST','/workspaces/local',{name,folderPath:actual},signal);}
    catch(e){ws=await find().catch(()=>null);if(!ws)throw e;}
    ws??=await find();
  }
  if(!ws?.id||ws.workspaceType==='remote')throw Error('新建测试工作区未在本地登记表中出现');
  return {id:ws.id,path:actual};
}

async function awaitPublishedWorkspaces(client, ids, signal) {
  // registerLocalWorkspace publishes a new registry generation asynchronously to the dev shell.
  const expr='(async(ids)=>{const info=await window.__MOBILEWORK_ELECTRON__.invokeDesktop("openworkServerInfo");const items=info?.lease?.workspaces;return Array.isArray(items)&&ids.every(id=>items.some(w=>w.id===id));})('+JSON.stringify(ids)+')';
  const end=Date.now()+10000;
  do{
    signal.throwIfAborted();
    if(await evaluate(client,expr,{awaitPromise:true}))return;
    await sleep(200,undefined,{signal});
  }while(Date.now()<end);
  throw blocked('测试工作区已登记，桌面尚未发布包含该工作区的租约');
}

async function captureFailure(client, job, row) {
  const ids=[row.workspaceId,row.peerWorkspaceId].filter(Boolean);
  const data=await evaluate(client,'('+function(allowed){
    const match=/^#\/workspace\/([^/]+)\/session(?:\/([^/?#]+))?/.exec(location.hash);
    const own=!!match && allowed.includes(decodeURIComponent(match[1]));
    const out={dedicatedWorkspace:own,login:location.hash.startsWith('#/login'),readyState:document.readyState,
      editor:!!document.querySelector('[contenteditable=true][data-lexical-editor=true]')};
    if(!own)return out;
    const panel=document.querySelector('[data-session-messages]');
    const rect=panel?.getBoundingClientRect();
    return {...out,workspaceId:decodeURIComponent(match[1]),sessionId:match[2],
      canSend:!!document.querySelector('button[aria-label="运行任务"]:not(:disabled)'),canStop:!!document.querySelector('button[aria-label=停止]'),
      visibleAssistantIds:[...(panel?.querySelectorAll('[data-message-role=assistant][data-message-id]')??[])].filter(e=>e.getClientRects().length).map(e=>e.dataset.messageId),
      clip:rect && rect.width>0 && rect.height>0 && !document.querySelector('[role=dialog]') ?
        {x:rect.x+scrollX,y:rect.y+scrollY,width:rect.width,height:rect.height,scale:1}:null};
  }.toString()+')('+JSON.stringify(ids)+')');
  if(!data)return;
  const {clip,...rest}=data;
  row.failure_ui={...rest,at:Date.now()};
  if(clip && row.turns.some(t=>t.sessionId===data.sessionId)){
    const shot=await client.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,clip});
    if(shot?.data){await writeFile(path.join(path.dirname(job.result_path),'failure-chat.png'),Buffer.from(shot.data,'base64'));row.failure_ui.screenshot='failure-chat.png';}
  }
}

async function stopOwnTurn(client,row,turn) {
  if(!turn?.sessionId||!turn.messageID)return false;
  return evaluate(client,'('+function(route,id){
    const users=[...document.querySelectorAll('[data-session-messages] [data-message-role=user][data-message-id]')].filter(el=>el.getClientRects().length);
    if(location.hash!==route || users.at(-1)?.dataset.messageId!==id)return false;
    const button=document.querySelector('button[aria-label=停止]');
    if(!button)return false;button.click();return true;
  }.toString()+')('+JSON.stringify('#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(turn.sessionId))+','+JSON.stringify(turn.messageID)+')');
}

export async function connectDev(config,{signal=new AbortController().signal,onEvent=()=>{}}={}) {
  const network=createNetworkObserver(onEvent);
  const {client,targetInfo}=await connectPage(config,signal,network.observe);
  try{
    for(const name of ['Network','Runtime','Page','Log','Inspector']) await client.send(name+'.enable');
    const loginSignal=deadline(config.loginTimeoutMs,signal);
    try{await awaitLogin(client,loginSignal,targetInfo,onEvent);}catch(e){
      if(loginSignal.aborted&&!signal.aborted)throw Object.assign(blocked('已连接 dev 客户端，等待 UAT 登录/工作台超时'),{targetInfo});
      throw e;
    }
    const api=await serverApi(client,signal);
    const createdWorkspaces=new Set();
    targetInfo.serverOrigin=api.origin;
    return {
      targetInfo,close:()=>client.close(),
      async run(job,row,{signal:caseSignal,save}){
        if(job.blockedReason)throw blocked(job.blockedReason);
        const local=AbortSignal.any([signal,caseSignal]);
        const boundedClient={send:(method,params)=>client.send(method,params,{signal:local})};
        const rows=[];
        try{
          const busy=await evaluate(boundedClient,"(ids=>{const id=/^#\\/workspace\\/([^/]+)/.exec(location.hash)?.[1];if(ids.includes(id))return false;const editor=document.querySelector('[contenteditable=true][data-lexical-editor=true]');return !!editor?.innerText.trim()||!!document.querySelector('button[aria-label=停止]');})("+JSON.stringify([...createdWorkspaces])+")");
          if(busy)throw blocked('当前个人会话有未发送草稿或任务正在运行，请切换到空白工作台');
          const ws=await ownWorkspace(api,job.workspace,config.runDir,'QA '+job.case_id+' '+job.run_id.slice(0,8),local);
          row.workspaceId=ws.id;
          const peer=job.peerWorkspace?await ownWorkspace(api,job.peerWorkspace,config.runDir,'QA '+job.case_id+' B '+job.run_id.slice(0,8),local):null;
          if(peer)row.peerWorkspaceId=peer.id;
          await save();
          const workspaceIds=[ws.id,peer?.id].filter(Boolean);
          for(const id of workspaceIds)createdWorkspaces.add(id);
          await awaitPublishedWorkspaces(boundedClient,workspaceIds,local);
          network.scope(api.origin,workspaceIds,rows);
          async function readEngine(route){
            const data=await api.request('GET','/workspace/'+encodeURIComponent(ws.id)+'/mobilecoder'+route,undefined,local);
            const turn=row.turns.at(-1);
            if(turn?.messageID && route==='/session/'+encodeURIComponent(turn.sessionId)+'/message' && Array.isArray(data))await observeEngine(data,turn,save,path.dirname(job.result_path));
            return data;
          }
          await exerciseDesktopJob({job,row,ws,peer,client:boundedClient,signal:local,readEngine,save,network:rows});
        }catch(e){
          const turn=row.turns.at(-1);
          const diagnostics=[];
          try{await captureFailure(client,job,row);}catch(err){diagnostics.push('renderer: '+cleanText(err.message));}
          if(turn?.status==='running'){
            turn.status=local.aborted?'timeout':'failed';turn.ended_at=Date.now();
            turn.reason=cleanText(e.message);
            turn.network=rows.filter(n=>n.sessionId===turn.sessionId && n.started_at>=turn.started_at);
            const submit=turn.network.find(n=>n.method==='POST'&&/\/(message|prompt_async)$/.test(n.path)&&(!n.messageID||n.messageID===turn.messageID));
            turn.operationId=submit?.operationId??null;turn.submit_request_id=submit?.request_id??null;
            turn.operation_id_source=turn.operationId?'request_header':null;
            try{turn.stop_requested=await stopOwnTurn(client,row,turn);}catch(err){diagnostics.push('stop: '+cleanText(err.message));}
          }
          if(diagnostics.length)row.diagnostic_errors=diagnostics;
          await save();throw e;
        }finally{
          network.reset();
          row.workspace_network=rows;
          await save();
        }
      }
    };
  }catch(e){client.close();e.targetInfo??=targetInfo;throw e;}
}
