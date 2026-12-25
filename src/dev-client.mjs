import {retainedRead,readTranscriptStamp} from './desktop-readback.mjs';
import path from 'node:path';
import {realpath,writeFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectSocket,evaluate,evaluateReadOnly,isCdpUnavailable,loopbackUrl} from './lib-cdp.mjs';
import {clearFailedDraft,exerciseDesktopJob,inventory,recoverStalledWorkspace,rejectedBeforeSession} from './dev-turn.mjs';
import {createNetworkObserver,desktopTransitionGuard,exactDesktopTerminal,hasActiveLaterSessionTurn,measureDesktopStage,observeEngine,operationIdHeader,pendingDesktopNavigation,pendingDesktopReplyRecovery,readLateDesktopReply,readSubmissionOperationId,reconcileDesktopReply,recordDesktopPromptRequest,recordResultVerification,turnProgressFingerprint} from './dev-observation.mjs';
import {cleanText,errorDetail} from './storage.mjs';
import {findReadablePrompt,nonDispatch,recoveryFromHeaders} from './submission-receipt.mjs';
import {failureSurface,observeFailedAttempt,observeStartupStop,ownsStalledTool,pendingStartupStop,productFailureError} from './desktop-settlement.mjs';
import {readWorkerFailure,readWaitingCancellation} from './worker-failure.mjs';
import {readBackQuestions,readSessionQuestions,reconcileQuestionReplies} from './question-assist.mjs';
import {cleanupQuestion,observeLateQuestions} from './question-timeout.mjs';
import {firstSendCapture} from './desktop-send-capture.mjs';
import {checkLateApproval} from './late-approval.mjs';
import {buildProbe,serverProbe,serverInfoExpression} from './desktop-bridge.mjs';
import {qaWorkspaceName} from './workspace-cleanup-prompt.mjs';

const shellProbe = `({bridge:typeof window.__MOBILEWORK_ELECTRON__?.invokeDesktop==="function",
  vite:!!document.querySelector('script[src*="/@vite/client"]'),
  compiled:!!document.querySelector('script[type="module"][src*="/assets/"]'),origin:location.origin})`;
const rendererBundle = probe => probe?.vite ? 'vite-dev' : probe?.compiled ? 'compiled' : 'unknown';
const healthProbe = `(()=>{
  const route = (window.__mobilework ?? window.__openwork)?.slice?.('route');
  const workspaceService = route ? (route.connected === true && route.tokenPresent === true ? 'ready' : 'waiting') : 'unobserved';
  return {state:document.readyState,login:location.hash.startsWith('#/login'),
    editor:!!document.querySelector('[contenteditable=true][data-lexical-editor=true]'),
    workspace:!!document.querySelector('[data-testid=workspace-section-header]'),workspaceService};
})()`;

export function canAttachDesktop(status) {
  return Boolean(status && !status.login && (status.workspace || status.editor) && status.workspaceService !== 'waiting');
}

export function followupReadRecoveryRoute(row) {
  const [previous, current]=row.turns.slice(-2);
  if(!/^[\w-]+$/.test(row.workspaceId??'') ||
    previous?.desktop_submit_state!=='settled' || !/^ses_[\w-]+$/.test(previous.sessionId??'') ||
    current?.index!==previous.index+1 || current.desktop_submit_state!=='attempted' ||
    !Number.isFinite(current.submitted_at) || (current.sessionId && current.sessionId!==previous.sessionId))return null;
  return '#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(previous.sessionId);
}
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
  if(snapshot.hostToken){credentials['X-OpenWork-Host-Token']=snapshot.hostToken;credentials['X-MobileWork-Host-Token']=snapshot.hostToken;}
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
      const cause=error.cause?.code;
      if(['ECONNRESET','ECONNREFUSED','EPIPE','UND_ERR_SOCKET'].includes(cause)){
        throw Object.assign(Error(method+' '+u.pathname+' 工作区服务连接中断（'+cause+'）',{cause:error}),
          {code:'WORKSPACE_CONNECTION_LOST'});
      }
      throw error;
    }
    const readReceipt=()=>{
      const recovery=r.status===204 && route.endsWith('/prompt_async') ? recoveryFromHeaders(r.headers) : null;
      const id=r.headers.get(operationIdHeader);
      const result={status:r.status,...readSubmissionOperationId(r.status,id)};
      if(r.status===204 && route.endsWith('/prompt_async'))
        result.operation_header={direct:id===null?'absent':result.operationId?'valid':'invalid'};
      if(recovery)result.run_recovery=recovery;
      return result;
    };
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
    rejectQuestion:(route,requestSignal)=>send('POST',route,undefined,requestSignal,{retry:false,receipt:true}),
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
  let inventory=null;
  const find=async()=>{
    const list=await api.request('GET','/workspaces',undefined,signal);
    const items=list.items??list.workspaces;
    if(!Array.isArray(items))throw Error('工作区登记接口缺少列表');
    if(!inventory){
      inventory={
        total:items.length,
        qaCount:items.filter(w=>typeof w.name==='string' && w.name.startsWith('QA ')).length,
        existingIds:items.filter(w=>typeof w.id==='string' && !(typeof w.path==='string' && path.relative(actual,w.path)==='')).map(w=>w.id),
      };
    }
    return items.find(w=>typeof w.path==='string' && path.relative(actual,w.path)==='');
  };
  let ws=await find();
  const created=!ws;
  if(!ws){
    // Registration can succeed before a connection failure. Reconcile before reporting failure.
    try{await api.request('POST','/workspaces/local',{name,folderPath:actual},signal);}
    catch(e){ws=await find().catch(()=>null);if(!ws)throw e;}
    ws??=await find();
  }
  if(!ws?.id||ws.workspaceType==='remote')throw Error('新建测试工作区未在本地登记表中出现');
  return {id:ws.id,path:actual,inventory,created};
}

function compactNetworkRows(rows) {
  let abortedSnapshots=0;
  return rows.filter(n=>{
    if(n.method==='OPTIONS')return false;
    if(n.method==='GET' && n.path?.endsWith('/snapshot') && n.error==='net::ERR_ABORTED'){
      abortedSnapshots++;
      return abortedSnapshots<=5;
    }
    return true;
  });
}

async function awaitPublishedWorkspaces(client, ids, signal) {
  // registerLocalWorkspace publishes a new registry generation asynchronously to the dev shell.
  const expr=serverInfoExpression((info,ids)=>{
    const items=info?.lease?.workspaces;
    return Array.isArray(items)&&ids.every(id=>items.some(w=>w.id===id));
  },ids);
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
    const dialog=document.querySelector('[role=dialog]');
    const dialogTitle=dialog?.querySelector('h1, h2')?.innerText?.trim()?.slice(0,120) || null;
    const out={dedicatedWorkspace:own,login:location.hash.startsWith('#/login'),readyState:document.readyState,
      editor:!!document.querySelector('[contenteditable=true][data-lexical-editor=true]'),
      route:location.hash.split('?')[0].slice(0,160),...(dialogTitle?{dialogTitle}:{})};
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
    if(location.hash.split('?')[0]!==route || users.at(-1)?.dataset.messageId!==id)return false;
    const button=[...document.querySelectorAll('button[aria-label=停止]')].find(el=>el.getClientRects().length);
    if(!button)return false;button.click();return true;
  }.toString()+')('+JSON.stringify('#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(turn.sessionId))+','+JSON.stringify(turn.messageID)+')');
}

export async function connectDev(config,{signal=new AbortController().signal,attachSignal=signal,onEvent=()=>{},onWorkspacesObserved=()=>{}}={}) {
  // A case can cancel startup without cancelling a connection already shared with later cases.
  const startupSignal=attachSignal===signal?signal:AbortSignal.any([signal,attachSignal]);
  let inventoryReported=false;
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

    async function reconnectPreflight(local,expectedRoute) {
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
        if(expectedRoute && await evaluate(candidate,'location.hash.split("?")[0]',{signal:recoverySignal})!==expectedRoute){
          throw blocked('续问恢复时已离开原测试会话','DESKTOP_TARGET_CHANGED');
        }
        await enableCapture(candidate,recoverySignal);
        recoverySignal.throwIfAborted();
        if(closed || !candidate.healthy) throw blocked('CDP 连接已断开','CDP_CONNECTION_LOST');
        api=replacement;
        client=candidate;
        network.attached();
        active=true;
      }catch(error){
        candidate.close();
        throw error;
      }
    }

    async function readFailure(workspaceId,turn,after,scope) {
      // A diagnostic probe must never consume the remaining reply budget or cause a resend.
      const probe=deadline(4000,scope);
      try {
        const worker=await readWorkerFailure({product:config.product,accountId:api.binding[1],
          turn,after,through:Date.now(),signal:probe});
        if(!worker)return null;
        const route='/workspace/'+encodeURIComponent(workspaceId)+'/sessions/'+encodeURIComponent(turn.sessionId)+'/snapshot';
        const snapshot=await api.request('GET',route,undefined,probe);
        return {worker,snapshot:snapshot?.item};
      }catch(error){
        scope.throwIfAborted();
        turn.failure_probe_error=errorDetail(error);
        return null;
      }
    }
    async function cleanupStalledApproval(row,turn,requests,save,scope,caseDir) {
      if(!createdWorkspaces.has(row.workspaceId) || turn.approval_cleanup)return;
      const current=await serverApi(client,signal,config.connectTimeoutMs,scope);
      if(!sameServerBinding(api,current))return;
      const ws=encodeURIComponent(row.workspaceId),sid=encodeURIComponent(turn.sessionId);
      const root='/workspace/'+ws+'/mobilecoder';
      const session='/session/'+sid;
      const read=path=>current.request('GET',root+path,undefined,scope);
      const args=['#/workspace/'+ws+'/session/'+sid,turn.messageID].map(x=>JSON.stringify(x)).join(',');
      const card=()=>evaluateReadOnly(client,'('+failureSurface.toString()+')('+args+')',{signal:scope});
      const [pending,messages]=await Promise.all([read('/permission'),read(session+'/message')]);
      const surface=await card();
      if(!ownsStalledTool({turn,workspaceId:row.workspaceId,requests,pending,messages,surface}))return;
      const cleanup=turn.approval_cleanup={status:'requested',requested_at:Date.now(),requestId:surface.pending.requestId};
      const ack=await current.request('POST',root+session+'/abort',{},scope);
      if(ack!==true)return;
      turn.stop_requested=true;
      cleanup.acknowledged_at=Date.now();
      await save();
      // A 200 on abort is not a terminal. Require a matching assistant and the pending UI to clear.
      for(let i=0;i<5;i++){
        const [after,permissions]=await Promise.all([read(session+'/message'),read('/permission')]);
        const terminal=exactDesktopTerminal(after,turn);
        const ui=await card();
        if(terminal?.info?.error?.name==='MessageAbortedError' && terminal.info.id===turn.assistant_message_id &&
            after.findLast(m=>m.info?.role==='user')?.info.id===turn.messageID &&
            ui?.stopped && !ui.pending && Array.isArray(permissions) && !permissions.some(p=>p.sessionID===turn.sessionId)){
          await observeEngine(after,turn,save,caseDir);
          cleanup.status='confirmed';
          turn.ended_at=cleanup.confirmed_at=Date.now();
          turn.desktop_submit_state='settled';
          return;
        }
        await sleep(500,undefined,{signal:scope});
      }
    }
    let pendingSubmission;
    let interactions=0;
    async function interact(action){
      interactions++;
      try{return await action();}finally{interactions--;}
    }
    async function reconcileTransition(job,row,{signal:local,save,late=false}) {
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
        let messages=turn && await readMessages(turn);
        if (turn && Array.isArray(messages)) {
          const progress=turnProgressFingerprint(messages,turn);
          if (progress && row.desktop_transition_guard) row.desktop_transition_guard.last_progress=progress;
          if (hasActiveLaterSessionTurn(messages,turn)) {
            turn.later_session_turn_pending=true;
            return false;
          }
        }
        let terminal=turn && exactDesktopTerminal(messages,turn);
        if (late && turn && !navigation && recovery?.turn===turn && pendingSubmission?.row===row &&
            createdWorkspaces.has(row.workspaceId) && Array.isArray(messages) &&
            (turn.question_events?.length || messages.some(m=>m.info?.parentID===turn.messageID &&
              m.parts?.some(p=>p.type==='tool' && p.tool==='question')))) {
          const base='/workspace/'+encodeURIComponent(row.workspaceId)+'/mobilecoder';
          const caseDir=path.dirname(job.result_path);
          if (!terminal) await observeEngine(messages,turn,save,caseDir);
          await interact(()=>observeLateQuestions({client,job,row,save,caseDir,network:pendingSubmission.rows,
            ws:{id:row.workspaceId,path:folder},questionMode:config.questionMode??'first',
            questionTimeoutSeconds:config.questionTimeoutSeconds,
            readEngine:(route,scope)=>currentApi.request('GET',base+route,undefined,scope)
          },turn,messages,local));
          if (turn.question_cleanup?.status==='confirmed') return !desktopTransitionGuard(row.turns,row);
          if (turn.pending_question && !terminal) return false;
        } else if (turn && !navigation && !turn.question_timeout && recovery?.turn===turn) {
          await readBackQuestions(row,turn,messages,local,save);
        }
        if (turn?.question_timeout) {
          if (!terminal || messages.findLast(m=>m.info?.role==='user' && m.info.sessionID===turn.sessionId)?.info.id!==turn.messageID) return false;
          const base='/workspace/'+encodeURIComponent(row.workspaceId)+'/mobilecoder';
          const list=await readSessionQuestions({ws:{path:folder},
            readEngine:route=>currentApi.request('GET',base+route,undefined,local)},turn,local);
          if (!list || list.pending.some(q=>q.sessionID===turn.sessionId)) return false;
        }
        if (turn && !terminal) {
          if (!navigation && pendingStartupStop(row) && pendingSubmission?.row===row &&
              createdWorkspaces.has(row.workspaceId)) {
            const route='#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(turn.sessionId);
            const args=[route,turn.messageID].map(v=>JSON.stringify(v)).join(',');
            const settled=await observeStartupStop({row,requests:pendingSubmission.rows,messages,signal:local,
              readEvidence:async (receipt,stopAt)=>{
                const worker=await readWaitingCancellation({product:config.product,accountId:api.binding[1],
                  turn,receipt,stopAt,signal:local});
                if (!worker) return {};
                const url='/workspace/'+encodeURIComponent(row.workspaceId)+'/sessions/'+encodeURIComponent(turn.sessionId)+'/snapshot';
                const snapshot=await currentApi.request('GET',url,undefined,local);
                const surface=await evaluateReadOnly(client,'('+failureSurface.toString()+')('+args+')',{signal:local});
                pendingSubmission.sample?.();
                return {worker,snapshot:snapshot?.item,surface};
              }});
            return settled && !desktopTransitionGuard(row.turns,row);
          }
          if (late && pendingSubmission?.row===row && createdWorkspaces.has(row.workspaceId) &&
              recovery?.turn===turn && !navigation && row.status==='timeout' && job.permission_mode==='full' &&
              !job.scenario_id && !job.special_driver && Array.isArray(messages) &&
              messages.findLast(m=>m.info?.role==='user')?.info.id===turn.messageID) {
            const caseDir=path.dirname(job.result_path);
            await observeEngine(messages,turn,save,caseDir);
            const last=messages.findLast(m=>m.info?.parentID===turn.messageID && m.info?.role==='assistant');
            if (last?.parts?.some(p=>p.type==='tool' && p.state?.status==='running')) {
              const base='/workspace/'+encodeURIComponent(row.workspaceId)+'/mobilecoder';
              const args=['#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(turn.sessionId),
                turn.messageID].map(v=>JSON.stringify(v)).join(',');
              const surface=await evaluateReadOnly(client,'('+failureSurface.toString()+')('+args+')',{signal:local});
              if(surface?.pending){
                const requests=pendingSubmission.rows;
                await checkLateApproval({job,ws:{id:row.workspaceId,path:folder},network:requests,
                  client,save,signal:local,interact,approvalAssist:config.approvalAssist,
                  readEngine:route=>currentApi.request('GET',base+route,undefined,local),
                  cleanup:()=>cleanupStalledApproval(row,turn,requests,save,local,caseDir)
                },turn,messages,surface);
                if(turn.approval_cleanup?.status==='confirmed')return !desktopTransitionGuard(row.turns,row);
              }
            }
          }
          if (navigation || turn.submit_channel==='desktop-loopback-engine' || turn.submission_http_status!==204 ||
              !turn.engine_user_message_observed_at || messages?.some(m=>m.info?.parentID===turn.messageID)) return false;
          const route='#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(turn.sessionId);
          const args=[route,turn.messageID].map(value=>JSON.stringify(value)).join(',');
          const surface=await evaluateReadOnly(client,'('+failureSurface.toString()+')('+args+')',{signal:local});
          const requests=pendingSubmission?.row===row ? pendingSubmission.rows : row.workspace_network??[];
          if (!await observeFailedAttempt({turn,workspaceId:row.workspaceId,requests,surface,save,signal:local,
            readFailure:(...args)=>readFailure(row.workspaceId,...args)})) return false;
          row.original_timeout={status:row.status,ended_at:row.ended_at,error:row.error};
          row.error=errorDetail(productFailureError(turn));
          row.status=turn.status='failed';
          row.reason=turn.reason=row.error.message;
          row.ended_at=turn.ended_at=turn.product_failure.confirmedAt;
          return !desktopTransitionGuard(row.turns,row);
        }
        if (recovery && recovery.turn === turn && !terminal.info.error) {
          const recovered=await reconcileDesktopReply(job,row,{
            firstMessages:messages, readMessages, readOutputs:inventory, save, caseDir:path.dirname(job.result_path), signal:local,
            readReply:async (bound,assistantId)=>{
              const route='#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(bound.sessionId);
              const args=[route,row.workspaceId,bound.messageID,assistantId,Boolean(job.scenario_id)].map(value=>JSON.stringify(value));
              const expression='('+readLateDesktopReply.toString()+')('+args.join(',')+',('+readTranscriptStamp.toString()+'),'+JSON.stringify(bound.transcript_key??null)+')';
              const result=await retainedRead(bound,'late-reply',timeoutMs=>evaluate(client,expression,{signal:local,timeoutMs}));
              if (pendingSubmission?.row===row) pendingSubmission.sample?.();
              return result;
            },
          });
          if (recovered) return true;
        }
        const verifyRoute=navigation ?? (turn?.submit_channel==='desktop-loopback-engine' ? null : turn);
        let rendererConfirmed=false;
        const allowRouteChangedEngineOnly=Boolean(turn && !navigation && !turn.question_timeout && !job.scenario_id &&
          row.error?.code==='DESKTOP_REPLY_ROUTE_CHANGED' && !terminal.info.error && terminal.info.finish==='stop');
        if (verifyRoute) {
          if ((verifyRoute.workspaceId && verifyRoute.workspaceId!==row.workspaceId) ||
              !verifyRoute.sessionId || !verifyRoute.messageID) return false;
          const route='#/workspace/'+encodeURIComponent(row.workspaceId)+'/session/'+encodeURIComponent(verifyRoute.sessionId);
          const verified=await evaluateReadOnly(client,'('+function(expected,workspaceId,userId,checkApproval) {
            if(location.hash.split('?')[0]!==expected || (localStorage.getItem('mobilework.react.activeWorkspace') ?? localStorage.getItem('openwork.react.activeWorkspace'))!==workspaceId)
              return false;
            const visible=el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]');
            if([...document.querySelectorAll('button[aria-label="停止"]')].some(visible)) return false;
            if([...document.querySelectorAll('div[class*="--mw-question-panel-border"]')].some(visible)) return false;
            if(checkApproval && [...document.querySelectorAll('[data-permission-request-id], [data-testid="sandbox-approval-panel"]')]
              .some(el=>visible(el) && !el.closest('[data-session-messages]'))) return false;
            const users=[...document.querySelectorAll('[data-session-messages="true"]:not([aria-hidden="true"]) [data-message-role="user"][data-message-id]')].filter(visible);
            return users.at(-1)?.dataset.messageId===userId;
          }.toString()+')('+[route,row.workspaceId,verifyRoute.messageID,Boolean(job.scenario_id)].map(value=>JSON.stringify(value)).join(',')+')',{signal:local});
          if (verified) rendererConfirmed=true;
          else if (!allowRouteChangedEngineOnly) return false;
        }
        if (turn && (recovery?.turn===turn || turn.retry_recovery || turn.later_session_turn_pending || turn.question_timeout || allowRouteChangedEngineOnly)) {
          // A newer assistant may have replaced the terminal while CDP checked the idle transcript.
          messages=await readMessages(turn);
          if (hasActiveLaterSessionTurn(messages,turn))return false;
          if (turn.question_timeout && messages.findLast(m=>m.info?.role==='user' && m.info.sessionID===turn.sessionId)?.info.id!==turn.messageID) return false;
          const confirmed=exactDesktopTerminal(messages,turn);
          if (!confirmed || confirmed.info.id!==terminal.info.id || confirmed.info.time.completed!==terminal.info.time.completed ||
            confirmed.info.finish!==terminal.info.finish || Boolean(confirmed.info.error)!==Boolean(terminal.info.error)) return false;
          terminal=confirmed;
        }
        pendingSubmission?.sample?.();
        if (row.turns.some(item=>item.submission_correlation==='ambiguous-http')) return false;
        if (turn) {
          await recordResultVerification(row,'迟到对账的原轮引擎回执',
            ()=>observeEngine(messages,turn,save,path.dirname(job.result_path)),local);
          if (turn.submit_channel==='desktop-loopback-engine') {
            const { observeDirectUser } = await import('./special-interaction.mjs');
            observeDirectUser(messages,turn);
            turn.engine_terminal_verified_at??=Date.now();
            turn.engine_terminal_verified_assistant_id=terminal.info.id;
            turn.assistant_message_id=terminal.info.id;
          }
          if (!rendererConfirmed && allowRouteChangedEngineOnly) {
            const observedAt=turn.engine_terminal_observed_at ?? Date.now();
            turn.engine_terminal_observed_at=observedAt;
            turn.route_changed_at??=turn.ended_at ?? observedAt;
            turn.ended_at=Math.max(turn.ended_at ?? 0, observedAt);
            turn.assistant_message_id=terminal.info.id;
            turn.text=(terminal.parts??[]).filter(part=>part.type==='text' && !part.synthetic && !part.ignored)
              .map(part=>part.text).join('');
            if (job.output_dir && job.expected?.files?.length) {
              await recordResultVerification(row,'引擎结束时的产物快照',async()=>{
                turn.outputs=await inventory(job.output_dir,job.expected.files);
                turn.engine_output_assistant_id=terminal.info.id;
              },local);
            }
          }
          turn.desktop_submit_state='settled';
          if(turn.question_timeout && rendererConfirmed){
            turn.question_cleanup={...turn.question_cleanup,status:'settled-late',confirmed_at:Date.now()};
            delete turn.pending_question;
          }
          if(turn.retry_recovery)turn.retry_recovery.transition_confirmed_at=Date.now();
          turn.desktop_settlement_readback={at:Date.now(),assistant_id:terminal.info.id,finish:terminal.info.finish??null,
            engine_error:!!terminal.info.error,renderer_confirmed:rendererConfirmed,
            ...(!rendererConfirmed && allowRouteChangedEngineOnly ? {reason:'route-changed'} : {})};
          if (recovery?.turn===turn && rendererConfirmed && terminal.info.finish==='stop' && !terminal.info.error &&
            !job.special_driver && !job.scenario_id) {
            const at=Date.now();
            const original_turn={status:turn.status,ended_at:turn.ended_at,reason:turn.reason,
              visible_text:turn.visible_text,desktop_reply_readback:turn.desktop_reply_readback};
            recordDesktopPromptRequest(turn,recovery.receipt);
            turn.text=(terminal.parts??[]).filter(part=>part.type==='text' && !part.synthetic && !part.ignored)
              .map(part=>part.text).join('');
            delete turn.visible_text;
            delete turn.reason;
            turn.assistant_message_id=terminal.info.id;
            turn.desktop_session_route_observed_at??=at;
            turn.desktop_user_message_observed_at??=at;
            turn.submission_correlation='http+dom';
            turn.status='completed';
            turn.ended_at=at;
            row.flow_recovery={status:'completed',turnIndex:turn.index,confirmed_at:at,
              elapsed_ms:Math.max(0,at-original_turn.ended_at),original_turn,evidence:{workspaceId:row.workspaceId,
                sessionId:turn.sessionId,messageID:turn.messageID,submitted_message_id:recovery.receipt.messageID,
                assistant_id:terminal.info.id,finish:terminal.info.finish,
                engine_completed_at:terminal.info.time.completed,request_id:recovery.receipt.request_id,
                http_status:204,operationId:recovery.receipt.operationId??null,renderer_reply_confirmed:false}};
          }
        }
        if (navigation) {
          row.desktop_navigation_reconciliation={status:'confirmed',at:Date.now(),sessionId:navigation.sessionId};
          delete row.desktop_navigation_pending;
        }
        return !desktopTransitionGuard(row.turns,row);
      } finally {
        if (pendingSubmission?.row===row) {
          if (late) {
            row.workspace_network=compactNetworkRows(pendingSubmission.rows);
            for (const turn of row.turns) reconcileQuestionReplies(turn,row.workspaceId,row.workspace_network);
          }
          if (!desktopTransitionGuard(row.turns,row) && !pendingDesktopReplyRecovery(job,row)) {
            pendingSubmission=undefined;
            network.reset();
          }
        }
        await save();
      }
    }

    const perfEnabledClients = new WeakSet();
    return {
      targetInfo,close,
      reconcileTransition,
      get interacting(){return interactions>0;},
      get healthy(){return !closed && client.healthy;},
      get workspaceServiceOrigin(){return api.origin;},
      get connectionBinding(){return [targetInfo.targetId,targetInfo.origin,...api.binding];},
      probeHealth:({signal:probeSignal=signal,timeoutMs=1500}={})=>evaluate(client,healthProbe,{signal:probeSignal,timeoutMs}),
      async listQaWorkspaces(listSignal = signal) {
        const scoped = deadline(10000, listSignal);
        const currentApi = await serverApi(client, signal, config.connectTimeoutMs, scoped);
        if (!sameServerBinding(api, currentApi)) throw blocked('读取工作区列表时发现测试窗口登录身份或工作区服务变化', 'DESKTOP_TARGET_CHANGED');
        const list = await currentApi.request('GET', '/workspaces', undefined, scoped);
        const items = list?.items ?? list?.workspaces;
        if (!Array.isArray(items)) throw Error('工作区登记接口缺少列表');
        return {items};
      },
      async removeQaWorkspace(id, removeSignal = signal) {
        const scoped = deadline(10000, removeSignal);
        const currentApi = await serverApi(client, signal, config.connectTimeoutMs, scoped);
        if (!sameServerBinding(api, currentApi)) throw blocked('清理工作区时发现测试窗口登录身份或工作区服务变化', 'DESKTOP_TARGET_CHANGED');
        return currentApi.request('DELETE', '/workspaces/' + encodeURIComponent(id), undefined, scoped);
      },
      async readMessageConflict(requestId,origin) {
        if(closed||!client?.healthy||origin!==api.origin)return null;
        const {body,base64Encoded}=await client.send('Network.getResponseBody',{requestId},{timeoutMs:750});
        if(typeof body!=='string'||body.length>32768)return null;
        const data=JSON.parse(base64Encoded?Buffer.from(body,'base64').toString('utf8'):body);
        return {code:data?.code,causeCode:data?.causeCode};
      },
      async readPerformanceMetrics({signal:perfSignal=signal,timeoutMs=1500}={}) {
        if (closed || !client?.healthy) return null;
        const limit = AbortSignal.timeout(timeoutMs);
        const scoped = perfSignal ? AbortSignal.any([perfSignal, limit]) : limit;
        if (!perfEnabledClients.has(client)) {
          await client.send('Performance.enable', {}, { signal: scoped, timeoutMs });
          perfEnabledClients.add(client);
        }
        const reply = await client.send('Performance.getMetrics', {}, { signal: scoped, timeoutMs });
        return Array.isArray(reply?.metrics) ? reply.metrics : null;
      },
      async run(job,row,{signal:caseSignal,save,exercise=exerciseDesktopJob,beforeFirstSubmission}){
        if(job.blockedReason)throw blocked(job.blockedReason);
        const local=AbortSignal.any([signal,caseSignal]);
        const firstSend=config.captureFirstSend ? firstSendCapture({socketUrl,targetInfo,product:config.product,row}) : null;
        const rows=[];
        let reconcileDesktopSubmission,registeredWorkspace;
        const boundedClient=scopedClient(()=>client,local,async(error,readSignal,{afterSubmit=false}={})=>{
          local.throwIfAborted();
          if(closed)return false;
          let expectedRoute;
          if(afterSubmit){
            reconcileDesktopSubmission?.();
            const turn=row.turns.at(-1);
            if(row.desktop_post_submit_recovery || turn?.submission_correlation==='ambiguous-http')return false;
            if(!findReadablePrompt(rows,row.workspaceId,turn)){
              // 仅恢复读取。重发还需客户端的派发前失败确认及引擎对账。
              expectedRoute=followupReadRecoveryRoute(row);
              if(!expectedRoute)return false;
            }
          } else if(row.desktop_recovery || row.turns.some(turn=>turn.submitted_at!=null || turn.messageID || turn.sessionId)) {
            return false;
          }
          const key=afterSubmit?'desktop_post_submit_recovery':'desktop_recovery';
          const recovery=row[key]={stage:row.desktop_stages?.at(-1)?.name,initial_code:error.code,status:'running'};
          const scope=readSignal?AbortSignal.any([readSignal,local]):local;
          try{
            await reconnectPreflight(scope,expectedRoute);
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
        try{
          await measureDesktopStage(row,'personal-draft-check',async()=>{
            const expression="(ids=>{const m=/^#\\/workspace\\/([^/]+)/.exec(location.hash);const id=m&&decodeURIComponent(m[1]);if(ids.includes(id))return false;const editor=document.querySelector('[contenteditable=true][data-lexical-editor=true]');return !!editor?.innerText.trim()||!!document.querySelector('button[aria-label=停止]');})("+JSON.stringify([...createdWorkspaces])+")";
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
            const ws=await ownWorkspace(api,job.workspace,config.runDir,qaWorkspaceName(job),local);
            if(!inventoryReported && ws.inventory){inventoryReported=true;onWorkspacesObserved(ws.inventory);}
            row.workspaceId=ws.id;
            row.workspaceCreated=ws.created;
            const peer=job.peerWorkspace?await ownWorkspace(api,job.peerWorkspace,config.runDir,qaWorkspaceName(job,true),local):null;
            if(peer){row.peerWorkspaceId=peer.id;row.peerWorkspaceCreated=peer.created;}
            return {ws,peer};
          });
          await save();
          const workspaceIds=[ws.id,peer?.id].filter(Boolean);
          for(const id of workspaceIds)createdWorkspaces.add(id);
          registeredWorkspace=ws;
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
          async function readWorkspace(route,requestSignal=local) {
            if(route!=='/runtime-config/skills/application')throw Error('未知的专项策略读取路径');
            const scope=requestSignal===local?local:AbortSignal.any([local,requestSignal]);
            return api.request('GET',route,undefined,scope);
          }
          async function readWorkspaceSessions(workspaceId, requestSignal=local) {
            if(!workspaceIds.includes(workspaceId))throw Error('只允许读取本题工作区的会话列表');
            const scope=requestSignal===local?local:AbortSignal.any([local,requestSignal]);
            return api.request('GET','/workspace/'+encodeURIComponent(workspaceId)+'/sessions',undefined,scope);
          }
          function probeWorkspaceEngine(requestSignal) {
            return api.request('GET',engineBase+'/global/health',undefined,AbortSignal.any([local,requestSignal]));
          }
          async function reloadWorkspace(route,sid) {
            const {reloadAndVerify}=await import('./reload-readiness.mjs');
            return reloadAndVerify({client:boundedClient,signal:local,row,ws,origin:api.origin,route,sid,readEngine,
              async verifyBinding(scope) {
                const current=await serverApi(boundedClient,signal,config.connectTimeoutMs,scope);
                if(!sameServerBinding(api,current))throw blocked('刷新后登录身份或工作区服务已变化','DESKTOP_TARGET_CHANGED');
                await awaitPublishedWorkspaces(boundedClient,[ws.id],scope);
                api=current;
              }});
          }
          await exercise({job,row,ws,peer,reloadWorkspace,client:boundedClient,cleanupClient,signal:local,campaignSignal:signal,interact,beforeFirstSubmission,
            beginFirstSend:()=>firstSend?.start(local,api.binding[1]),
            endFirstSend:()=>firstSend?.finish(),
            approvalAssist:Boolean(config.approvalAssist),
            desktopModel:config.desktopModel,
            questionMode:config.questionMode ?? 'first',
            questionTimeoutSeconds:config.questionTimeoutSeconds ?? 60,
            readFailure:(...args)=>readFailure(ws.id,...args),
            readEngine,engineWrite,readWorkspace,readWorkspaceSessions,probeWorkspaceEngine,save,network:rows,
            async rejectProtocolQuestion(id,pendingRoute,scope){
              if(job.case_id!=='WB-QUESTION-02'||!createdWorkspaces.has(ws.id)||row.workspaceId!==ws.id||
                !/^que_[\w-]+$/.test(id)||!/^\/question\?directory=[^&]+$/.test(pendingRoute))
                throw Error('取消追问未绑定本题工作区');
              const query=pendingRoute.slice(pendingRoute.indexOf('?'));
              return api.rejectQuestion(engineBase+'/question/'+id+'/reject'+query,AbortSignal.any([scope,local]));
            },
            workspaceServiceOrigin:api.origin,
            registerSubmissionObserver: reconcile=>{reconcileDesktopSubmission=reconcile;}});
        }catch(e){
          reconcileDesktopSubmission?.();
          const turn=row.turns.at(-1);
          const diagnostics=[];
          if(network.closedAt && !local.aborted && !turn?.product_failure &&
              (isCdpUnavailable(e) || e.code==='WORKSPACE_CONNECTION_LOST' || e.message==='fetch failed')){
            close();
            e=Object.assign(Error('桌面目标已关闭，原轮状态须保留待核对',{cause:e}),{code:'DESKTOP_TARGET_CLOSED'});
          }
          const unavailable=!client.healthy || isCdpUnavailable(e) || e.code==='DESKTOP_TARGET_CHANGED';
          const diagnosticClient=(timeoutMs=3000)=>scopedClient(()=>client,deadline(timeoutMs,signal));
          if(unavailable){
            const submitted=turn?.submitted_at!=null;
            row.desktop_failure={stage:submitted?'after-submit':'before-submit',code:e.code,method:e.method};
            if(network.closedAt)row.desktop_failure.target_closed_at=network.closedAt;
            if(!submitted)e.blocked=true;
            row.draft_cleanup={status:'preserved',reason:'desktop-unavailable'};
          }else{
            try{await captureFailure(diagnosticClient(),job,row);}catch(err){diagnostics.push('renderer: '+cleanText(err.message));}
            const firstSendStalled=e.code==='DESKTOP_WORKSPACE_MODEL_RUNTIME_STALLED' && rejectedBeforeSession(turn);
            const routeStalled=!turn && (e.code==='DESKTOP_WORKSPACE_ROUTE_UNREADY' ||
              (e.name==='TimeoutError' && ['draft-route','renderer-workspace'].includes(row.desktop_stages?.at(-1)?.name)));
            try{
              row.draft_cleanup=await clearFailedDraft(diagnosticClient(rejectedBeforeSession(turn)?8500:3000),
                row,turn,createdWorkspaces,reconcileDesktopSubmission);
            }
            catch(err){row.draft_cleanup={status:'unverified',reason:'cleanup-error'};diagnostics.push('draft cleanup: '+cleanText(err.message));}
            if((firstSendStalled || routeStalled) && !signal.aborted && registeredWorkspace && createdWorkspaces.has(registeredWorkspace.id)){
              // The case may have expired, but user cancellation must still win.
              // Never replay the failed prompt or replace its original verdict.
              try{
                await recoverStalledWorkspace({client,row,ws:registeredWorkspace,origin:api.origin,
                  signal:deadline(15000,signal),reconcile:reconcileDesktopSubmission,
                  async verifyBinding(scope){
                    const current=await serverApi(client,signal,config.connectTimeoutMs,scope);
                    if(!sameServerBinding(api,current))throw blocked('工作区超时恢复时窗口身份或服务已变化','DESKTOP_TARGET_CHANGED');
                    await awaitPublishedWorkspaces(client,[registeredWorkspace.id],scope);
                  }});
              }catch(err){
                row.workspace_recovery.error=errorDetail(err);
                diagnostics.push('工作区超时恢复: '+cleanText(err.message));
              }
            }
          }
          if(turn?.status==='running'){
            turn.status=e.blocked?'blocked':local.aborted||e.name==='TimeoutError'?'timeout':'failed';turn.ended_at=Date.now();
            turn.reason=cleanText(e.message);
            if(turn.sessionId)turn.network=compactNetworkRows(rows.filter(n=>n.sessionId===turn.sessionId && n.started_at>=turn.started_at));
            reconcileDesktopSubmission?.();
            const lateReplyPending=!signal.aborted && turn.status==='timeout' &&
              pendingDesktopReplyRecovery(job,{...row,status:'timeout',workspace_network:rows});
            if(turn.question_timeout){
              if(!unavailable && !signal.aborted && createdWorkspaces.has(row.workspaceId)){
                try{
                  // The case can expire before the question timer. Batch cancellation still wins.
                  const scope=deadline(15000,signal);
                  const current=await serverApi(client,signal,config.connectTimeoutMs,scope);
                  if(sameServerBinding(api,current)){
                    const base='/workspace/'+encodeURIComponent(row.workspaceId)+'/mobilecoder';
                    await cleanupQuestion({turn,ws:{id:row.workspaceId,path:job.workspace},network:rows,client,signal:scope,save,
                      readEngine:route=>current.request('GET',base+route,undefined,scope),caseDir:path.dirname(job.result_path)});
                  }
                }catch(err){diagnostics.push('追问超时清理: '+cleanText(err.message));}
              }
            }else if(!unavailable && e.code==='PERMISSION_AUTO_RESOLVE_STALLED' && !local.aborted){
              try{await cleanupStalledApproval(row,turn,rows,save,deadline(15000,local),path.dirname(job.result_path));}
              catch(err){diagnostics.push('审批挂起清理: '+cleanText(err.message));}
            }else if(!unavailable&&!nonDispatch(turn)&&!turn.product_failure&&turn.submit_channel!=='desktop-loopback-engine'&&
                turn.desktop_submit_state!=='not-submitted'&&!turn.later_session_turn_pending&&
                !['APPROVAL_UI_IDENTITY_UNVERIFIED','WORKSPACE_CONNECTION_LOST','DESKTOP_REPLY_ROUTE_CHANGED'].includes(e.code)&&
                !turn.route_interruptions?.some(gap=>!gap.restored_at)&&!turn.abortReceipt&&
                !turn.engine_terminal_observed_at&&turn.submission_correlation!=='ambiguous-http'&&!lateReplyPending){
              turn.stop_attempted_at=Date.now();
              try{turn.stop_requested=await stopOwnTurn(diagnosticClient(),row,turn);}catch(err){diagnostics.push('stop: '+cleanText(err.message));}
            }
          }
          if(diagnostics.length)row.diagnostic_errors=diagnostics;
          await save();throw e;
        }finally{
          await firstSend?.finish();
          reconcileDesktopSubmission?.();
          row.workspace_network=compactNetworkRows(rows);
          for (const turn of row.turns) reconcileQuestionReplies(turn,row.workspaceId,row.workspace_network);
          const transition=desktopTransitionGuard(row.turns,row);
          if(transition) {
            row.desktop_transition_guard=transition;
            pendingSubmission={row,sample:reconcileDesktopSubmission,rows};
          } else network.reset();
          await save();
        }
      }
    };
  }catch(e){close();e.targetInfo??=targetInfo;throw e;}
}
