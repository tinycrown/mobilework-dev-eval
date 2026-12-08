import path from 'node:path';
import {realpath,writeFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectSocket,evaluate,evaluateReadOnly,isCdpUnavailable,loopbackUrl} from './lib-cdp.mjs';
import {clearFailedDraft,exerciseDesktopJob,inventory} from './dev-turn.mjs';
import {createNetworkObserver,desktopTransitionGuard,exactDesktopTerminal,measureDesktopStage,observeEngine,operationIdHeader,pendingDesktopNavigation,pendingDesktopReplyRecovery,readLateDesktopReply,readSubmissionOperationId,reconcileDesktopReply,recordResultVerification} from './dev-observation.mjs';
import {cleanText,errorDetail} from './storage.mjs';

const shellProbe = `({bridge:typeof window.__MOBILEWORK_ELECTRON__?.invokeDesktop==="function",
  vite:!!document.querySelector('script[src*="/@vite/client"]'),
  compiled:!!document.querySelector('script[type="module"][src*="/assets/"]'),origin:location.origin})`;
const rendererBundle = probe => probe?.vite ? 'vite-dev' : probe?.compiled ? 'compiled' : 'unknown';
const healthProbe = `(()=>{
  const route = window.__openwork?.slice?.('route');
  const workspaceService = route ? (route.connected === true && route.tokenPresent === true ? 'ready' : 'waiting') : 'unobserved';
  return {state:document.readyState,login:location.hash.startsWith('#/login'),
    editor:!!document.querySelector('[contenteditable=true][data-lexical-editor=true]'),
    workspace:!!document.querySelector('[data-testid=workspace-section-header]'),workspaceService};
})()`;

export function canAttachDesktop(status) {
  return Boolean(status && !status.login && (status.workspace || status.editor) && status.workspaceService !== 'waiting');
}
const bridge = (name, fields) => '(async()=>{const b=await window.__MOBILEWORK_ELECTRON__.invokeDesktop('+JSON.stringify(name)+');if(!b)return null;return '+fields+'})()';
const buildProbe = bridge('appBuildInfo','({version:b.version,productVersion:b.productVersion,gitSha:b.gitSha,devMode:b.openworkDevMode})');
const serverProbe = bridge('openworkServerInfo','({running:b.running,baseUrl:b.baseUrl,token:b.ownerToken||b.clientToken,hostToken:b.hostToken,registryEpoch:b.lease?.registryEpoch,serverInstanceId:b.serverInstanceId,identity:b.identity})');
const deadlineSources = new WeakMap();
export function deadline(ms, signal) {
  const timeout = AbortSignal.timeout(ms);
  const combined = AbortSignal.any([signal, timeout]);
  // Node 22 weakly references the source signals. Keep them alive while this deadline is in use.
  deadlineSources.set(combined, [signal, timeout]);
  return combined;
}
const blocked = (message,code) => Object.assign(Error(message),{blocked:true,...(code?{code}:{})});
const messageRoute = /^\/session\/ses_[\w-]+\/message(?:\/[\w-]+)?$/;

function scopedClient(getClient, signal, recoverReadOnly) {
  return {recoverReadOnly,send(method,params,{signal:requestSignal,timeoutMs}={}){
    const scope=requestSignal?AbortSignal.any([signal,requestSignal]):signal;
    return getClient().send(method,params,{signal:scope,timeoutMs});
  }};
}

async function connectPage(config, signal, onEvent) {
  const cdp = loopbackUrl(config.cdpUrl);
  const connectSignal = deadline(config.connectTimeoutMs,signal);
  let last='尚未发现 DevTools 监听端口';
  let lastPhase='target-list';
  do{
    let phase='target-list';
    let selected;
    try{
      const res=await fetch(new URL('/json/list',cdp),{signal:deadline(3000,connectSignal),redirect:'error'});
      if(!res.ok)throw Error('CDP HTTP '+res.status);
      const candidates=(await res.json()).filter(t=>{
        if(t.type!=='page'||!t.webSocketDebuggerUrl)return false;
        try { const u=loopbackUrl(t.url);return !u.pathname.includes('overlay.html'); }catch{return false;}
      });
      let candidateFailed=false;
      for(const t of candidates){
        if(connectSignal.aborted)break;
        let ws;
        try{ws=loopbackUrl(t.webSocketDebuggerUrl,'ws:');}catch{continue;}
        if(ws.port!==cdp.port || ws.pathname!=='/devtools/page/'+t.id)continue;
        let candidate;
        try{
          phase='websocket';
          candidate=await connectSocket(ws.href,onEvent,deadline(5000,connectSignal));
          phase='renderer-probe';
          const probe=await evaluate(candidate,shellProbe,{signal:connectSignal});
          if(!probe?.bridge||probe.origin!==new URL(t.url).origin)continue;
          phase='desktop-bridge';
          const build=await evaluate(candidate,buildProbe,{awaitPromise:true,signal:connectSignal});
          if(!build || !(build.devMode===true||probe.vite===true))continue;
          if(selected?.client.healthy)throw blocked('发现多个 MobileWork dev 主窗口，请在指定 CDP 端口保留一个主窗口');
          selected?.client.close();
          selected={client:candidate,socketUrl:ws.href,targetInfo:{targetId:t.id,origin:probe.origin,build,rendererBundle:rendererBundle(probe)}};
          candidate=null;
        }catch(error){
          if(error.blocked)throw error;
          candidateFailed=true;
          lastPhase=phase;
          last=cleanText(error.message);
        }finally{candidate?.close();}
      }
      if(!connectSignal.aborted && selected?.client.healthy)return selected;
      selected?.client.close();
      if(!candidateFailed&&!connectSignal.aborted){
        lastPhase='target-qualification';
        last='CDP 已就绪，尚未找到有 MobileWork 桥的 dev 主窗口';
      }
    }catch(e){
      selected?.client.close();
      if(e.blocked)throw e;
      if(!connectSignal.aborted || lastPhase===phase){lastPhase=phase;last=cleanText(e.message);}
    }
    if(connectSignal.aborted)break;
    try{await sleep(300,undefined,{signal:connectSignal});}catch{break;}
  }while(!connectSignal.aborted);
  signal.throwIfAborted();
  const labels={'target-list':'读取调试目标','websocket':'建立 WebSocket','renderer-probe':'探测渲染端',
    'desktop-bridge':'读取桌面桥','target-qualification':'确认测试窗口'};
  throw Object.assign(blocked('连接调试窗口超时（'+labels[lastPhase]+'） '+cdp.origin+'。'+last,
    'CDP_CONNECT_TIMEOUT'),{connectionPhase:lastPhase});
}

async function awaitLogin(client, signal, info, emit) {
  let published='';
  do{
    signal.throwIfAborted();
    const status=await evaluateReadOnly(client,healthProbe,{signal});
    info.renderer=status;
    if(published!==JSON.stringify(status)){
      published=JSON.stringify(status);emit('DevEval.rendererHealth',status);
    }
    if(canAttachDesktop(status))return;
    await sleep(400,undefined,{signal});
  }while(true);
}

export async function serverApi(client, signal, waitMs, startupScope=signal) {
  const startupSignal=deadline(waitMs,startupScope);
  let snapshot;
  try {
    // The renderer can accept input before the main process publishes its runtime lease.
    while (true) {
      startupSignal.throwIfAborted();
      snapshot=await evaluateReadOnly(client,serverProbe,{awaitPromise:true,signal:startupSignal});
      if(snapshot?.running && snapshot.baseUrl && snapshot.token && snapshot.registryEpoch)break;
      await sleep(300,undefined,{signal:startupSignal});
    }
  } catch(error) {
    signal.throwIfAborted();
    startupScope.throwIfAborted();
    if(!startupSignal.aborted)throw error;
    throw blocked('桌面桥已连接，等待本地工作区服务发布有效租约超时（'+waitMs+' ms）','CDP_CONNECT_TIMEOUT');
  }
  const origin=loopbackUrl(snapshot.baseUrl).origin;
  const credentials={Authorization:'Bearer '+snapshot.token};
  if(snapshot.hostToken)credentials['X-OpenWork-Host-Token']=snapshot.hostToken;
  let epoch=snapshot.registryEpoch;
  async function send(method,route,data,requestSignal,{retry,receipt}) {
    const u=new URL(route,origin);
    if(u.origin!==origin)throw Error('无效的本地服务路径');
    const headers={...credentials,'Content-Type':'application/json'};
    if(epoch)headers['X-MW-Registry-Epoch']=epoch;
    const attemptSignal=deadline(method==='POST'?30000:12000,requestSignal);
    function checkDeadline(error) {
      requestSignal.throwIfAborted();
      if(attemptSignal.aborted)throw Object.assign(Error(method+' '+u.pathname+' 工作区服务请求超时',{cause:error}),{
        name:'TimeoutError',code:'WORKSPACE_REQUEST_TIMEOUT'
      });
    }
    let r;
    try {
      r=await fetch(u,{method,headers,signal:attemptSignal,redirect:'error',
        body:data===undefined?undefined:JSON.stringify(data)});
    } catch (error) {
      checkDeadline(error);
      throw error;
    }
    const readReceipt=()=>({status:r.status,...readSubmissionOperationId(r.status,r.headers.get(operationIdHeader))});
    if(r.status===204)return receipt?readReceipt():null;
    let result;try{result=await r.json();}catch(error){checkDeadline(error);if(r.ok)throw Error('工作区服务返回了非 JSON 数据');}
    if(!r.ok){
      const newEpoch=result?.details?.registryEpoch;
      if(method==='GET'&&retry&&r.status===409&&newEpoch&&newEpoch!==epoch){
        epoch=newEpoch;return send(method,route,data,requestSignal,{retry:false,receipt});
      }
      const code=result?.causeCode??result?.code;
      throw Object.assign(Error(method+' '+u.pathname+' HTTP '+r.status+(typeof code==='string'?' ('+cleanText(code)+')':'')),{httpStatus:r.status});
    }
    if(route==='/workspaces'&&typeof result?.registryEpoch==='string')epoch=result.registryEpoch;
    return receipt?readReceipt():result;
  }
  return {
    origin,
    binding:[snapshot.serverInstanceId,snapshot.identity?.accountId,snapshot.identity?.authSessionId,
      snapshot.identity?.identityGeneration],
    request:(method,route,data,requestSignal=signal,retry=true)=>send(method,route,data,requestSignal,{retry,receipt:false}),
    requestPromptReceipt:(route,data,requestSignal=signal)=>send('POST',route,data,requestSignal,{retry:false,receipt:true}),
  };
}

export function sameServerBinding(left,right) {
  const [instance,account,login,generation]=left.binding;
  return left.origin===right.origin && left.binding.length===4 && right.binding.length===left.binding.length &&
    [instance,account,login].every(value=>typeof value==='string' && value.length>0) &&
    Number.isSafeInteger(generation) && generation>=0 &&
    left.binding.every((value,index)=>value===right.binding[index]);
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
  const leaseSignal=deadline(20000,signal);
  try{
    while(!leaseSignal.aborted){
      if(await evaluateReadOnly(client,expr,{awaitPromise:true,signal:leaseSignal}))return;
      await sleep(200,undefined,{signal:leaseSignal});
    }
  }catch(error){
    signal.throwIfAborted();
    if(!leaseSignal.aborted)throw error;
  }
  throw blocked('测试工作区已登记，桌面尚未发布包含该工作区的租约','WORKSPACE_LEASE_TIMEOUT');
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
    const button=[...document.querySelectorAll('button[aria-label=停止]')].find(el=>el.getClientRects().length);
    if(!button)return false;button.click();return true;
  }.toString()+')('+JSON.stringify('#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(turn.sessionId))+','+JSON.stringify(turn.messageID)+')');
}

export async function connectDev(config,{signal=new AbortController().signal,attachSignal=signal,onEvent=()=>{}}={}) {
  // A case can cancel startup without cancelling a connection already shared with later cases.
  const startupSignal=attachSignal===signal?signal:AbortSignal.any([signal,attachSignal]);
  const network=createNetworkObserver(onEvent);
  const {client:initial,targetInfo,socketUrl}=await connectPage(config,startupSignal,network.observe);
  let client=initial;
  let closed=false;
  function close() {
    closed=true;
    client.close();
  }
  async function enableCapture(socket,scope) {
    for(const name of ['Network','Runtime','Page','Log','Inspector']) {
      await socket.send(name+'.enable',{}, {signal:scope});
    }
  }
  try{
    await enableCapture(client,startupSignal);
    const loginSignal=deadline(config.loginTimeoutMs,startupSignal);
    try{await awaitLogin(client,loginSignal,targetInfo,onEvent);}catch(e){
      if(loginSignal.aborted&&!startupSignal.aborted){
        const waitingForWorkspace = !targetInfo.renderer?.login && targetInfo.renderer?.workspaceService === 'waiting';
        const error = waitingForWorkspace
          ? blocked('桌面调试连接和编辑器已就绪，渲染层工作区服务连接超时','WORKSPACE_RENDERER_NOT_READY')
          : blocked('已连接 dev 客户端，等待登录或工作台就绪超时','CDP_CONNECT_TIMEOUT');
        throw Object.assign(error,{targetInfo});
      }
      throw e;
    }
    let api=await serverApi(client,signal,config.connectTimeoutMs,startupSignal);
    startupSignal.throwIfAborted();
    const createdWorkspaces=new Set();
    targetInfo.serverOrigin=api.origin;

    async function reconnectPreflight(local) {
      const recoverySignal=deadline(Math.min(config.connectTimeoutMs,15000),local);
      client.close();
      let active=false;
      const candidate=await connectSocket(socketUrl,(method,params)=>{
        if(active)network.observe(method,params);
      },recoverySignal);
      try{
        const probe=await evaluate(candidate,shellProbe,{signal:recoverySignal});
        const build=await evaluate(candidate,buildProbe,{awaitPromise:true,signal:recoverySignal});
        if(!probe?.bridge || probe.origin!==targetInfo.origin || rendererBundle(probe)!==targetInfo.rendererBundle || !build ||
          ['devMode','version','productVersion','gitSha'].some(key=>build[key]!==targetInfo.build[key])){
          throw blocked('原测试窗口的来源或版本已变化','DESKTOP_TARGET_CHANGED');
        }
        await awaitLogin(candidate,recoverySignal,targetInfo,onEvent);
        const replacement=await serverApi(candidate,signal,config.connectTimeoutMs,recoverySignal);
        if(!sameServerBinding(api,replacement)){
          throw blocked('原测试窗口的登录身份或工作区服务已变化','DESKTOP_TARGET_CHANGED');
        }
        await enableCapture(candidate,recoverySignal);
        recoverySignal.throwIfAborted();
        if(closed || !candidate.healthy) throw blocked('CDP 连接已断开','CDP_CONNECTION_LOST');
        api=replacement;
        client=candidate;
        active=true;
      }catch(error){
        candidate.close();
        throw error;
      }
    }

    let pendingSubmission;
    async function reconcileTransition(job,row,{signal:local,save}) {
      if (pendingSubmission?.row===row) pendingSubmission.sample?.();
      try {
        const guard=desktopTransitionGuard(row.turns,row);
        const recovery=pendingDesktopReplyRecovery(job,row);
        if (!guard && !recovery) return true;
        const turn=row.turns.find(item=>item.index===guard?.turnIndex) ?? recovery?.turn;
        const navigation=pendingDesktopNavigation(row);
        if (guard?.reason==='SUBMISSION_AMBIGUOUS' ||
            (turn && (!/^ses_[\w-]+$/.test(turn.sessionId??'') || !/^msg_[\w-]+$/.test(turn.messageID??''))) ||
            !row.workspaceId) return false;
        const currentApi=await serverApi(client,signal,config.connectTimeoutMs,local);
        if (!sameServerBinding(api,currentApi)) throw blocked('核对原回合时发现测试窗口登录身份或工作区服务变化','DESKTOP_TARGET_CHANGED');
        const folder=await realpath(job.workspace);
        const list=await currentApi.request('GET','/workspaces',undefined,local);
        const workspaces=list?.items??list?.workspaces;
        if (!Array.isArray(workspaces) || !workspaces.some(item=>item.id===row.workspaceId &&
            item.workspaceType!=='remote' && typeof item.path==='string' && path.relative(folder,item.path)==='')) return false;
        const readMessages=async turn=>{
          const route=new URL('/workspace/'+encodeURIComponent(row.workspaceId)+'/mobilecoder/session/'+
            encodeURIComponent(turn.sessionId)+'/message', currentApi.origin);
          if (job.special_driver) route.searchParams.set('directory',folder);
          return currentApi.request('GET',route.pathname+route.search,undefined,local);
        };
        const messages=turn && await readMessages(turn);
        const terminal=turn && exactDesktopTerminal(messages,turn);
        if (turn && !terminal) return false;
        if (recovery && recovery.turn === turn && !terminal.info.error) {
          return await reconcileDesktopReply(job,row,{
            firstMessages:messages, readMessages, readOutputs:inventory, save, caseDir:path.dirname(job.result_path), signal:local,
            readReply:async (bound,assistantId)=>{
              const route='#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(bound.sessionId);
              const args=[route,row.workspaceId,bound.messageID,assistantId,Boolean(job.scenario_id)].map(value=>JSON.stringify(value));
              const result=await evaluateReadOnly(client,'('+readLateDesktopReply.toString()+')('+args.join(',')+')',{signal:local});
              if (pendingSubmission?.row===row) pendingSubmission.sample?.();
              return result;
            },
          });
        }
        const verifyRoute=navigation ?? (turn?.submit_channel==='desktop-loopback-engine' ? null : turn);
        if (verifyRoute) {
          if ((verifyRoute.workspaceId && verifyRoute.workspaceId!==row.workspaceId) ||
              !verifyRoute.sessionId || !verifyRoute.messageID) return false;
          const route='#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(verifyRoute.sessionId);
          const verified=await evaluateReadOnly(client,'('+function(expected,workspaceId,userId) {
            if(location.hash.split('?')[0]!==expected || localStorage.getItem('openwork.react.activeWorkspace')!==workspaceId)
              return false;
            const visible=el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]');
            if([...document.querySelectorAll('button[aria-label="停止"]')].some(visible)) return false;
            const users=[...document.querySelectorAll('[data-session-messages] [data-message-role="user"][data-message-id]')].filter(visible);
            return users.at(-1)?.dataset.messageId===userId;
          }.toString()+')('+[route,row.workspaceId,verifyRoute.messageID].map(value=>JSON.stringify(value)).join(',')+')',{signal:local});
          if (!verified) return false;
        }
        pendingSubmission?.sample?.();
        if (row.turns.some(item=>item.submission_correlation==='ambiguous-http')) return false;
        if (turn) {
          if (recovery?.turn===turn) {
            await recordResultVerification(row,'迟到对账的引擎错误回执',
              ()=>observeEngine(messages,turn,save,path.dirname(job.result_path)),local);
          }
          turn.desktop_submit_state='settled';
          turn.desktop_settlement_readback={at:Date.now(),assistant_id:terminal.info.id,finish:terminal.info.finish??null,
            engine_error:!!terminal.info.error,renderer_confirmed:!!verifyRoute};
        }
        if (navigation) {
          row.desktop_navigation_reconciliation={status:'confirmed',at:Date.now(),sessionId:navigation.sessionId};
          delete row.desktop_navigation_pending;
        }
        return !desktopTransitionGuard(row.turns,row);
      } finally {
        if (pendingSubmission?.row===row) {
          if (!desktopTransitionGuard(row.turns,row) && !pendingDesktopReplyRecovery(job,row)) {
            pendingSubmission=undefined;
            network.reset();
          }
        }
        await save();
      }
    }

    return {
      targetInfo,close,
      reconcileTransition,
      get healthy(){return !closed && client.healthy;},
      get connectionBinding(){return [targetInfo.targetId,targetInfo.origin,...api.binding];},
      probeHealth:({signal:probeSignal=signal,timeoutMs=1500}={})=>evaluate(client,healthProbe,{signal:probeSignal,timeoutMs}),
      async run(job,row,{signal:caseSignal,save,exercise=exerciseDesktopJob}){
        if(job.blockedReason)throw blocked(job.blockedReason);
        const local=AbortSignal.any([signal,caseSignal]);
        const boundedClient=scopedClient(()=>client,local,async(error,readSignal)=>{
          local.throwIfAborted();
          if(closed || row.desktop_recovery || row.turns.some(turn=>turn.submitted_at!=null || turn.messageID || turn.sessionId))return false;
          const recovery=row.desktop_recovery={stage:row.desktop_stages?.at(-1)?.name,initial_code:error.code,status:'running'};
          const scope=readSignal?AbortSignal.any([readSignal,local]):local;
          try{
            await reconnectPreflight(scope);
            recovery.status='recovered';
            return true;
          }catch(recoveryError){
            recovery.status='failed';
            recovery.error=errorDetail(recoveryError);
            scope.throwIfAborted();
            if(recoveryError.code==='DESKTOP_TARGET_CHANGED')throw recoveryError;
            throw error;
          }
        });
        const cleanupClient={send(method,params,{signal:requestSignal,timeoutMs=3000}={}){
          if(!['Page.removeScriptToEvaluateOnNewDocument','Runtime.evaluate'].includes(method)){
            throw Error('专项清理只允许撤销本轮页面探针');
          }
          const budget=Math.min(timeoutMs,3000);
          const scope=requestSignal?AbortSignal.any([signal,requestSignal]):signal;
          return client.send(method,params,{signal:deadline(budget,scope),timeoutMs:budget});
        }};
        const rows=[];
        let reconcileDesktopSubmission;
        try{
          await measureDesktopStage(row,'personal-draft-check',async()=>{
            const expression="(ids=>{const id=/^#\\/workspace\\/([^/]+)/.exec(location.hash)?.[1];if(ids.includes(id))return false;const editor=document.querySelector('[contenteditable=true][data-lexical-editor=true]');return !!editor?.innerText.trim()||!!document.querySelector('button[aria-label=停止]');})("+JSON.stringify([...createdWorkspaces])+")";
            const busy=await evaluateReadOnly(boundedClient,expression,{signal:local});
            if(typeof busy!=='boolean')throw blocked('桌面草稿检查未取得明确结果');
            if(busy)throw blocked('当前个人会话有未发送草稿或任务正在运行，请切换到空白工作台');
          });
          const {ws,peer}=await measureDesktopStage(row,'workspace-registration',async()=>{
            const current=await serverApi(boundedClient,signal,config.connectTimeoutMs,local);
            if(!sameServerBinding(api,current)){
              throw blocked('原测试窗口的登录身份或工作区服务已变化','DESKTOP_TARGET_CHANGED');
            }
            api=current;
            const ws=await ownWorkspace(api,job.workspace,config.runDir,'QA '+job.case_id+' '+job.run_id.slice(0,8),local);
            row.workspaceId=ws.id;
            const peer=job.peerWorkspace?await ownWorkspace(api,job.peerWorkspace,config.runDir,'QA '+job.case_id+' B '+job.run_id.slice(0,8),local):null;
            if(peer)row.peerWorkspaceId=peer.id;
            return {ws,peer};
          });
          await save();
          const workspaceIds=[ws.id,peer?.id].filter(Boolean);
          for(const id of workspaceIds)createdWorkspaces.add(id);
          await measureDesktopStage(row,'workspace-lease',()=>awaitPublishedWorkspaces(boundedClient,workspaceIds,local));
          network.scope(api.origin,workspaceIds,rows);
          const engineBase='/workspace/'+encodeURIComponent(ws.id)+'/mobilecoder';
          function engineRoute(route) {
            if(!job.special_driver)return engineBase+route;
            const url=new URL(engineBase+route,api.origin);
            url.searchParams.set('directory',ws.path);
            return url.pathname+url.search;
          }
          async function readEngine(route,requestSignal=local){
            const scope=requestSignal===local?local:AbortSignal.any([local,requestSignal]);
            const target=engineRoute(route);
            let data;
            try{data=await api.request('GET',target,undefined,scope);}
            catch(error){
              scope.throwIfAborted();
              if(error.code!=='WORKSPACE_REQUEST_TIMEOUT'||!messageRoute.test(route))throw error;
              data=await api.request('GET',target,undefined,scope);
            }
            scope.throwIfAborted();
            const turn=row.turns.at(-1);
            if(turn?.messageID && route==='/session/'+encodeURIComponent(turn.sessionId)+'/message' && Array.isArray(data))await observeEngine(data,turn,save,path.dirname(job.result_path));
            return data;
          }
          const ownSessions=new Set();
          async function engineWrite(route,data,{receipt=false}={}) {
            const match=/^\/session\/(ses_[\w-]+)\/(prompt_async|abort|seed)$/.exec(route);
            if(route!=='/session' && !(match && ownSessions.has(match[1]) &&
              (match[2]!=='seed' || job.case_id==='SES-RELOAD-LIVE'))){
              throw Error('写操作必须属于本题新建的会话');
            }
            const requestSignal=match && route.endsWith('/abort') && local.aborted ? AbortSignal.timeout(5000) : local;
            if(receipt) {
              if(match?.[2]!=='prompt_async')throw Error('仅异步提交支持受理回执');
              const identity={workspaceId:ws.id,sessionId:match[1],messageID:data?.messageID??null};
              const accepted=await api.requestPromptReceipt(engineRoute(route),data,requestSignal);
              return {...accepted,...identity};
            }
            const result=await api.request('POST',engineRoute(route),data,requestSignal);
            if(route==='/session' && /^ses_[\w-]+$/.test(result?.id))ownSessions.add(result.id);
            return result;
          }
          async function readWorkspace(route) {
            if(route!=='/runtime-config/skills/application')throw Error('未知的专项策略读取路径');
            return api.request('GET',route,undefined,local);
          }
          async function readWorkspaceSessions(workspaceId, requestSignal=local) {
            if(!workspaceIds.includes(workspaceId))throw Error('只允许读取本题工作区的会话列表');
            const scope=requestSignal===local?local:AbortSignal.any([local,requestSignal]);
            return api.request('GET','/workspace/'+encodeURIComponent(workspaceId)+'/sessions',undefined,scope);
          }
          await exercise({job,row,ws,peer,client:boundedClient,cleanupClient,signal:local,campaignSignal:signal,
            readEngine,engineWrite,readWorkspace,readWorkspaceSessions,save,network:rows,
            workspaceServiceOrigin:api.origin,
            registerSubmissionObserver: reconcile=>{reconcileDesktopSubmission=reconcile;}});
        }catch(e){
          reconcileDesktopSubmission?.();
          const turn=row.turns.at(-1);
          const diagnostics=[];
          const unavailable=!client.healthy || isCdpUnavailable(e) || e.code==='DESKTOP_TARGET_CHANGED';
          const diagnosticClient=()=>scopedClient(()=>client,deadline(3000,signal));
          if(unavailable){
            const submitted=turn?.submitted_at!=null;
            row.desktop_failure={stage:submitted?'after-submit':'before-submit',code:e.code,method:e.method};
            if(!submitted)e.blocked=true;
            row.draft_cleanup={status:'preserved',reason:'desktop-unavailable'};
          }else{
            try{await captureFailure(diagnosticClient(),job,row);}catch(err){diagnostics.push('renderer: '+cleanText(err.message));}
            try{row.draft_cleanup=await clearFailedDraft(diagnosticClient(),row,turn,createdWorkspaces);}
            catch(err){row.draft_cleanup={status:'unverified',reason:'cleanup-error'};diagnostics.push('draft cleanup: '+cleanText(err.message));}
          }
          if(turn?.status==='running'){
            turn.status=e.blocked?'blocked':local.aborted||e.name==='TimeoutError'?'timeout':'failed';turn.ended_at=Date.now();
            turn.reason=cleanText(e.message);
            if(turn.sessionId)turn.network=rows.filter(n=>n.sessionId===turn.sessionId && n.started_at>=turn.started_at);
            reconcileDesktopSubmission?.();
            const lateReplyPending=!signal.aborted && turn.status==='timeout' &&
              pendingDesktopReplyRecovery(job,{...row,status:'timeout',workspace_network:rows});
            if(!unavailable&&e.code!=='APPROVAL_UI_IDENTITY_UNVERIFIED'&&!turn.abortReceipt&&
                !turn.engine_terminal_observed_at&&turn.submission_correlation!=='ambiguous-http'&&!lateReplyPending){
              try{turn.stop_requested=await stopOwnTurn(diagnosticClient(),row,turn);}catch(err){diagnostics.push('stop: '+cleanText(err.message));}
            }
          }
          if(diagnostics.length)row.diagnostic_errors=diagnostics;
          await save();throw e;
        }finally{
          reconcileDesktopSubmission?.();
          row.workspace_network=rows;
          const transition=desktopTransitionGuard(row.turns,row);
          if(transition) {
            row.desktop_transition_guard=transition;
            pendingSubmission={row,sample:reconcileDesktopSubmission};
          } else network.reset();
          await save();
        }
      }
    };
  }catch(e){close();e.targetInfo??=targetInfo;throw e;}
}
