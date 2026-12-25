import {watchTranscript,readTranscriptStamp,retainTranscriptStamp,retainedRead} from './desktop-readback.mjs';
import {revealWorkspaceAction,chooseModel,modelMenu} from './desktop-controls.mjs';
import assert from "node:assert/strict";
import {snapshotDeliveries} from "./delivery-evidence.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { evaluate, evaluateReadOnly } from "./lib-cdp.mjs";
import { exactDesktopTerminal, exactDesktopUser, isEngineObservationTimeout, measureDesktopStage, readEngineForPoll,
  recordDesktopPromptRequest as recordSubmission, recordResultVerification, submissionObservationMs } from "./dev-observation.mjs";
import { maybeApprove, maybeAssistStalledApproval, verifyApproval } from "./unified-approval.mjs";
import { approvalPrompt, validateApprovalFixture } from "./approval-fixture.mjs";
import { observeQuestions } from "./question-assist.mjs";
import { questionDeadline } from "./question-timeout.mjs";
import { switchWhileRunning } from "./unified-workspace-active.mjs";
import { errorDetail } from "./storage.mjs";
import { assertPromptDispatch, findAcceptedPromptRequest, findReadablePrompt, nonDispatch, samePromptOperation, submittedMessageId } from "./submission-receipt.mjs";
import { failureSurface, nextObservationDelay, observeFailedAttempt, permissionAttempts, productFailureError, rendererReadingSession, syncRecoveryActions } from "./desktop-settlement.mjs";

const input='[contenteditable="true"][data-lexical-editor="true"]';
const fileInput='div:has(> div [data-composer-toolbar-items]) > input[type="file"][multiple]';
const activeTranscript='[data-session-messages="true"]:not([aria-hidden="true"])';
const modelRejection='[data-error-code="MW104030002"][data-failure-identity="composerModelUnavailable"]';
const desktopReplyReadbackMs=60000;
const desktopReplyReadbackTimeout=cause=>Object.assign(Error("引擎已结束，桌面正文读回达到独立时限",{cause}),{
  name:"TimeoutError",code:"DESKTOP_REPLY_READBACK_TIMEOUT"
});
function pageExpression(fn,args){
  return "("+fn.toString()+")("+args.map(v=>typeof v==="function"?"("+v.toString()+")":JSON.stringify(v)).join(",")+")";
}

function firstSendPreparationFailures(){
  const matches=[];
  for(const alert of document.querySelectorAll('[role="alert"][aria-busy="false"]:has([role="progressbar"])')){
    if(!alert.getClientRects().length || alert.closest('[aria-hidden="true"]'))continue;
    const terminal=alert.getAttribute("data-mw-first-send-terminal");
    let reason;
    if(terminal!==null){
      if(terminal!=="before-create")continue;
      reason=alert.getAttribute("data-mw-first-send-reason");
    }else{
      const title=alert.querySelector("h1")?.innerText.trim();
      const message=alert.querySelector("p")?.innerText.trim();
      if(title==="工作区准备失败")reason="workspace-preparation-failed";
      if((title==="仍在准备工作区" && message==="模型仍在准备中，请稍后重试") ||
        (title==="Still preparing the workspace" && message==="The models are still preparing. Please try again in a moment.")){
        reason="model-runtime-stalled";
      }
    }
    if(reason==="workspace-preparation-failed" || reason==="model-runtime-stalled")matches.push({alert,reason});
  }
  return matches;
}

function unsubmittedResendButton(expectedId,click=false){
  const visible=el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]');
  const roots=[...document.querySelectorAll('[data-mw-unsubmitted-prompt]')].filter(visible);
  if(roots.length!==1)return null;
  const id=roots[0].getAttribute('data-mw-unsubmitted-prompt');
  if(!/^msg_[\w-]+$/.test(id??"") || (expectedId && id!==expectedId))return null;
  const buttons=[...roots[0].querySelectorAll('button[data-session-failure-action="resend"]:not(:disabled)')].filter(visible);
  if(buttons.length!==1)return null;
  if(click)buttons[0].click();
  return id;
}
function routeExpression(route,fn,args){
  return "(()=>{if(location.hash.split('?')[0]!=="+JSON.stringify(route)+")throw Error('当前窗口已离开本题会话');return "+pageExpression(fn,args)+";})()";
}
function page(client,fn,...args){return evaluate(client,pageExpression(fn,args),{timeoutMs:5000});}
function inRoute(client,route,fn,...args){
  return evaluate(client,routeExpression(route,fn,args),{timeoutMs:5000});
}
function readPage(client,signal,fn,...args){
  return evaluateReadOnly(client,pageExpression(fn,args),{timeoutMs:5000,signal});
}
function readInRoute(client,signal,route,fn,...args){
  return evaluateReadOnly(client,routeExpression(route,fn,args),{timeoutMs:5000,signal});
}
async function until(signal,fn,label,budget=30000,delay=()=>300){
  const end=Date.now()+budget;
  do{signal.throwIfAborted();const value=await fn();if(value)return value;await sleep(Math.max(0,Math.min(delay(),end-Date.now())),undefined,{signal});}while(Date.now()<end);
  throw Object.assign(Error(label+"，等待超时"),{name:"TimeoutError"});
}
export function draftAttachments(sel,record,operation,expected=""){
  const picker=document.querySelector(sel);
  const root=picker?.closest('[data-home-guide="composer"]') ?? picker?.parentElement?.parentElement;
  const visible=el=>el?.getClientRects().length && !el.closest('[aria-hidden="true"]');
  const currentRemoveLabels=['Remove','移除','删除','Удалить'];
  const chips=[...(root?.querySelectorAll("div.truncate.font-medium, span.truncate.font-medium")??[])].filter(visible).flatMap(element=>{
    const name=element.textContent.trim();
    if(!name)return [];
    if(element.tagName==="SPAN"){
      // The current chip shows its remove button only on hover.
      const remove=element.nextElementSibling;
      const host=element.closest('[data-composer-attachment]');
      if(host){
        const id=element.closest('[data-attachment-chip]')?.getAttribute('data-attachment-chip');
        return id && remove?.matches('button[type="button"][data-attachment-remove]') &&
          remove.getAttribute('data-attachment-remove')===id ? [{id,name,remove,host}] : [];
      }
      return remove?.matches('button[type="button"]') && currentRemoveLabels.includes(remove.getAttribute('aria-label'))
        ? [{name,remove}] : [];
    }
    const remove=element.parentElement?.parentElement?.querySelector(":scope > button[title]");
    return visible(remove) ? [{name,remove}] : [];
  });
  const names=chips.map(chip=>chip.name).sort();
  if(!operation)return names;
  if(location.hash.split("?")[0]!==record.route || (localStorage.getItem("mobilework.react.newTaskDraftWorkspace") ?? localStorage.getItem("openwork.react.newTaskDraftWorkspace"))!==record.workspaceId)
    return {status:"preserved",reason:"draft-target-changed"};
  if(!root?.matches('[data-home-guide="composer"]') || document.querySelectorAll(sel).length!==1 ||
    JSON.stringify(names)!==JSON.stringify(record.names))
    return {status:"preserved",reason:"attachments-changed"};
  const editor=root.querySelector('[contenteditable="true"][data-lexical-editor="true"]');
  const inline=chips.some(chip=>chip.host);
  if(!visible(editor) || (!inline && (editor.innerText.trim() || editor.querySelector('[contenteditable=false]'))) ||
    [...document.querySelectorAll('[role="dialog"][aria-modal="true"],button[aria-label="停止"]')].some(visible))
    return {status:"preserved",reason:"draft-not-empty-or-active"};
  // In the inline editor the first paragraph starts with non-editable
  // decorators. Only those exact hosts may be excluded from the draft.
  // Reconstruct text per paragraph, never by deleting filenames from innerText.
  function inlineBody(){
    if(document.querySelectorAll('[contenteditable="true"][data-lexical-editor="true"]').length!==1 ||
       new Set(chips.map(chip=>chip.id)).size!==chips.length ||
       editor.querySelectorAll('[data-composer-attachment]').length!==chips.length)return;
    const lines=[];
    let caret;
    for(const block of editor.childNodes){
      if(block.nodeName!=="P")return;
      const nodes=[...block.childNodes];
      if(!lines.length){
        for(const chip of chips)if(!chip.host || nodes.shift()!==chip.host)return;
        const first=nodes[0];
        if(first?.matches?.('span[data-lexical-text]:not([contenteditable=false])') && !first.childElementCount && first.textContent==="\u200b"){
          caret=nodes.shift().firstChild;
        }
      }
      // Lexical appends a placeholder BR after an empty paragraph or a terminal line break.
      if(nodes.at(-1)?.nodeName==="BR" && (nodes.length===1 || nodes.at(-2).nodeName==="BR"))nodes.pop();
      let line="";
      for(const node of nodes){
        if(node.nodeName==="BR")line+="\n";
        else if(node.matches?.('span[data-lexical-text]:not([contenteditable=false])') && !node.childElementCount)line+=node.textContent;
        else return;
      }
      lines.push(line);
    }
    if(lines.length)return {value:lines.join("\n"),caret};
  }
  const body=inline?inlineBody():null;
  if((inline && !body) || (operation!=="claim" && Boolean(record.inline)!==inline))
    return {status:"preserved",reason:"unknown-draft-structure"};
  const key=Symbol.for("mobilework.eval.draft-attachment-claim");
  // Returning from the first-send failure card can remount the chip. In that
  // case only the very same File instance, still keyed to that chip, is proof
  // of ownership. Do not identify a user's replacement by its filename.
  function ownedFile(chip){
    if(typeof File!=="function" || !chip.remove.matches?.("[data-attachment-remove]"))return;
    const property=Object.keys(chip.remove).find(k=>k.startsWith("__reactFiber$"));
    let node=property && chip.remove[property];
    // A Lexical decorator is mounted through a portal. Its React key is the
    // Lexical node key. The attachment ID is shared by the chip and its button.
    const keys=new Set();
    if(chip.id)keys.add(chip.id);
    for(let depth=0;node && depth<32;depth++,node=node.return){
      if(!chip.id && typeof node.key==="string")keys.add(node.key);
      if(!Array.isArray(node.memoizedProps?.attachments))continue;
      // React keeps the DOM expando across commits. Do not use a stale
      // alternate's File after a same-name replacement reuses this button.
      let top=node;
      while(top.return)top=top.return;
      const current=top.stateNode?.current && top.stateNode.current!==top ? node.alternate : node;
      const list=current?.memoizedProps?.attachments;
      if(!Array.isArray(list))continue;
      const matches=list.filter(a=>a?.name===chip.name && keys.has(a.id) && a.file instanceof File);
      return matches.length===1 ? matches[0].file : undefined;
    }
  }
  if(operation==="claim"){
    if(inline && (body.value!=="" || !body.caret))
      return {status:"preserved",reason:"draft-not-empty-or-active"};
    const identities=chips.map(chip=>[chip.remove,ownedFile(chip)]);
    if(inline && identities.some(([,file])=>!file))
      return {status:"preserved",reason:"attachment-ownership-unconfirmed"};
    window[key]=inline
      ? {token:record.token,idsByFile:new WeakMap(identities.map(([,file],i)=>[file,chips[i].id]))}
      : {token:record.token,buttons:new WeakSet(chips.map(chip=>chip.remove)),
        fileByButton:new WeakMap(identities),files:new WeakSet(identities.map(p=>p[1]).filter(Boolean))};
    return {status:"claimed",inline};
  }
  const claim=window[key];
  if(claim?.token!==record.token || !chips.every(chip=>{
    if(chip.remove.disabled)return false;
    const file=ownedFile(chip);
    if(inline)return !!file && claim.idsByFile?.get(file)===chip.id;
    if(claim.buttons?.has(chip.remove))return !claim.fileByButton || claim.fileByButton.get(chip.remove)===file;
    return !!file && claim.files?.has(file);
  }))
    return {status:"preserved",reason:"attachment-ownership-unconfirmed"};
  if(inline){
    if(operation==="read")return {status:"verified",value:body.value};
    if(body.value!==expected)return {status:"preserved",reason:"text-changed"};
    if(operation==="focus" || operation==="ready"){
      if(!body.caret || editor.getAttribute("aria-readonly")==="true")return {status:"preserved",reason:"caret-missing"};
      const selection=document.getSelection();
      if(operation==="focus"){
        editor.focus();
        selection?.collapse(body.caret,0);
      }
      const focused=document.activeElement===editor && selection?.isCollapsed && selection.anchorNode===body.caret;
      return {status:focused?"ready":"preserved",reason:focused?undefined:"caret-changed"};
    }
    if(expected && document.activeElement!==editor)return {status:"preserved",reason:"editor-not-exclusively-active"};
  }
  if(operation!=="remove")return {status:"preserved",reason:"unknown-operation"};
  const next=chips[0];
  if(!next?.remove.isConnected)return {status:"preserved",reason:"attachment-ownership-unconfirmed"};
  if(chips.length===1)delete window[key];
  next.remove.click();
  return {status:"attempted",attachment:next.name};
}

async function openWorkspaceDraft(client, workspaceId, route, signal, network) {
  // The workspace row action both navigates and binds the first-send target.
  // A raw workspace hash can render a loading view without a composer.
  const before=await readPage(client,signal,()=>location.hash.split("?")[0]);
  const safeDraft=(selector,attachments)=>{
    const visible=el=>el.getClientRects().length>0&&!el.closest('[aria-hidden="true"]');
    const editor=[...document.querySelectorAll(selector)].find(visible);
    const reasons=[];
    if(editor?.innerText.trim())reasons.push("输入框非空");
    if(editor?.querySelector('[contenteditable=false]'))reasons.push("输入框含附件标签");
    if(attachments.length)reasons.push("存在待发附件");
    if([...document.querySelectorAll('button[aria-label="停止"]')].some(visible))reasons.push("停止按钮可见");
    return reasons;
  };
  const safeDraftExpression="("+safeDraft.toString()+")("+JSON.stringify(input)+","+pageExpression(draftAttachments,[fileInput])+")";
  const safeInCurrentRoute="location.hash.split('?')[0]==="+JSON.stringify(before)+"&&("+safeDraftExpression+").length===0";
  await until(signal,()=>readPage(client,signal,()=>!!document.querySelector('[data-testid="workspace-section-header"]')),
    "等待工作区列表就绪");
  async function expandList() {
    await inRoute(client,before,()=>{
      if(!document.querySelector('[data-testid="workspace-scroll"]'))
        document.querySelector('button#workspace-heading')?.click();
    });
  }
  await expandList();
  // Desktop registration can precede the renderer fetching the new list.
  const rowVisible=()=>readInRoute(client,signal,before,id=>!!document.getElementById(id),workspaceId);
  const rowDeadline=Date.now()+2000;
  let listed=await rowVisible();
  while(!listed && Date.now()<rowDeadline){
    await sleep(250,undefined,{signal});
    listed=await rowVisible();
  }
  if(!listed){
    assert(await evaluateReadOnly(client,safeInCurrentRoute,{signal}),"当前桌面有草稿或任务正在运行，不能刷新工作区列表");
    // Refresh the workspace list without destroying the current document or its SSE.
    await inRoute(client,before,id=>{window.dispatchEvent(new CustomEvent('mobilework:settings:workspace-registry-changed',{detail:{workspaceId:id,source:'eval-harness'}}));window.dispatchEvent(new Event('mobilework-server-settings-changed'));window.dispatchEvent(new Event('openwork-server-settings-changed'));},workspaceId);
    await expandList();
  }
  const workspaceAction=(id,click)=>{
    const item=document.getElementById(id);
    if(!item?.closest('[data-testid="workspace-scroll"]'))return false;
    const buttons=item.querySelectorAll('[data-workspace-row-header] [data-workspace-actions] > button[data-slot="tooltip-trigger"]:not([aria-haspopup])');
    if(buttons.length!==1 || buttons[0].disabled || !buttons[0].getClientRects().length)return false;
    if(click)buttons[0].click();
    return true;
  };
  const visible=()=>readInRoute(client,signal,before,workspaceAction,workspaceId,false);
  const reveal=async()=>await visible() || (await revealWorkspaceAction(client,signal,before,workspaceId) && await visible());
  await until(signal,reveal,"未找到本题工作区行的新建任务入口");
  // Evaluate the last safety check in the same command as the UI action.
  const action=`(()=>{const reasons=[];if(location.hash.split("?")[0]!==${JSON.stringify(before)})reasons.push("路由已变化");
    reasons.push(...(${safeDraftExpression}));
    if(reasons.length)return {ok:false,reasons};
    const clicked=${pageExpression(workspaceAction,[workspaceId,true])};
    return clicked ? {ok:true} : {ok:false,reasons:["工作区新建按钮不可用"]};})()`;
  const navigation={networkIndex:network.length,startedAt:Date.now()};
  let draftResult=await evaluate(client,action,{signal});
  // Only a definite pre-click refusal can be repeated. A lost reply must never cause another click.
  if(draftResult?.ok===false && draftResult.reasons?.length===1 && draftResult.reasons[0]==="工作区新建按钮不可用"){
    await until(signal,reveal,"工作区新建按钮已隐藏");
    draftResult=await evaluate(client,action,{signal});
  }
  assert(draftResult && draftResult?.ok!==false,"桌面状态已变化，未打开本题草稿"+(draftResult?.reasons?.length ? "（"+draftResult.reasons.join("、")+"）" : ""));
  await until(signal,()=>readPage(client,signal,(id,h,s)=>{
    const editor=document.querySelector(s);
    return location.hash.split("?")[0]===h && (localStorage.getItem("mobilework.react.newTaskDraftWorkspace") ?? localStorage.getItem("openwork.react.newTaskDraftWorkspace"))===id &&
      !!editor && !editor.innerText.trim();
  },workspaceId,route,input),"新任务草稿尚未绑定本题工作区");
  return navigation;
}

export function rendererWorkspaceState(workspaceId, workspacePath, origin, route, ignoreCase, sessionId){
  const sameRoute=location.hash.split('?')[0]===route;
  const state=(window.__mobilework ?? window.__openwork)?.slice?.('route');
  if(!state)return {source:'network',sameRoute};
  const entry=state.workspaces?.find(item=>item.id===workspaceId);
  const normalize=value=>{
    const normalized=String(value??'').replace(/\\/g,'/').replace(/\/+$/,'');
    return ignoreCase?normalized.toLowerCase():normalized;
  };
  let sameOrigin=false;
  try{sameOrigin=new URL(state.baseUrl).origin===origin;}catch{}
  return {source:'inspector',sameRoute,sameOrigin,connected:state.connected===true,
    tokenPresent:state.tokenPresent===true,loading:state.loading===true||entry?.loading===true,
    workspaceLoading:entry?.loading===true,
    workspaceMatches:Boolean(entry && entry.workspaceType!=='remote' && normalize(entry.path)===normalize(workspacePath)),
    bound:state.selectedWorkspaceId===workspaceId && (sessionId ? state.selectedSessionId===sessionId : !state.selectedSessionId),
    routeError:Boolean(state.routeError||entry?.error)};
}

function rendererWorkspaceRequests(network,workspaceId,navigation){
  const listPath='/workspace/'+encodeURIComponent(workspaceId)+'/sessions';
  return network.slice(navigation.networkIndex).filter(request=>request.workspaceId===workspaceId &&
    request.path===listPath && request.method==='GET' && request.started_at>=navigation.startedAt);
}

export function rendererWorkspaceReceipt(network,workspaceId,navigation){
  return rendererWorkspaceRequests(network,workspaceId,navigation).find(request=>request.http_status===200 &&
    Number.isFinite(request.finished_at) && request.finished_at>=request.started_at && !request.error);
}

function boundRendererWorkspace(state){
  return state.source==='inspector' && state.sameRoute && state.sameOrigin && state.connected && state.tokenPresent &&
    state.workspaceMatches && state.bound && !state.routeError;
}

export function rendererWorkspaceReady(state,receipt){
  if(!state?.sameRoute)return false;
  if(state.source==='network')return !!receipt;
  return boundRendererWorkspace(state) && !state.workspaceLoading && (!state.loading || !!receipt);
}

export async function waitForRendererWorkspace({client,signal,row,ws,network,workspaceServiceOrigin,probeWorkspaceEngine},route,navigation){
  const args=[ws.id,ws.path,workspaceServiceOrigin,route,path.sep==='\\'];
  const probeController=new AbortController();
  let engineProbe,refreshRequested=false;
  try{
    const refreshAt=Date.now()+12000;
    const end=refreshAt+12000;
    let refreshConsidered=false;
    do{
      signal.throwIfAborted();
      // Read the renderer after the probe completes to revalidate the draft and its connection.
      const observedProbe=engineProbe;
      const state=await readPage(client,signal,rendererWorkspaceState,...args);
      signal.throwIfAborted();
      if(!state?.sameRoute)throw Object.assign(Error('等待工作区连接时离开了本题草稿'),{code:'DESKTOP_DRAFT_ROUTE_CHANGED',blocked:true});
      const receipt=rendererWorkspaceReceipt(network,ws.id,navigation);
      const requests=rendererWorkspaceRequests(network,ws.id,navigation);
      const list=receipt??requests.at(-1);
      const diagnostic=row.renderer_workspace={...state,refreshRequested,
        ...(observedProbe && {engineProbe:observedProbe}),
        ...(list && {sessionList:{request_id:list.request_id,http_status:list.http_status??null,
          finished_at:list.finished_at??null,...(list.error && {error:list.error})}}),
      };
      const bound=boundRendererWorkspace(state);
      const ready=rendererWorkspaceReady(state,receipt);
      if(ready || (bound && observedProbe?.status==='healthy')){
        diagnostic.ready=true;
        diagnostic.readySource=ready ? (receipt?'browser-session-list':'renderer-ready') : 'scoped-engine-health';
        if(receipt)diagnostic.request_id=receipt.request_id;
        return;
      }
      if(bound && !engineProbe && probeWorkspaceEngine){
        // This scoped health read does not initialize a directory or wait for the sidebar's session list.
        engineProbe={status:'pending'};
        const timeout=AbortSignal.timeout(8000);
        const probeSignal=AbortSignal.any([signal,probeController.signal,timeout]);
        void Promise.resolve().then(()=>probeWorkspaceEngine(probeSignal)).then(result=>{
          engineProbe={status:result?.healthy===true?'healthy':'unhealthy'};
        },error=>{
          const status=timeout.aborted?'timeout':probeSignal.aborted?'aborted':'failed';
          engineProbe={status,...errorDetail(error),...(error?.httpStatus && {http_status:error.httpStatus})};
        });
      }
      if(!refreshConsidered && Date.now()>=refreshAt){
        refreshConsidered=true;
        const {source,sameOrigin,connected,workspaceMatches}=state;
        const refreshWorkspace=source==='network' || (sameOrigin && connected && workspaceMatches);
        // Let an in-flight scoped list finish. A second refresh must not supersede it or move the receipt boundary.
        const pending=requests.some(request=>request.finished_at==null && !request.error);
        if(!refreshWorkspace || !pending){
          await inRoute(client,route,(id,scoped)=>{
            if(scoped){
              window.dispatchEvent(new CustomEvent('mobilework:settings:workspace-registry-changed',{detail:{workspaceId:id,source:'eval-harness'}}));
              window.dispatchEvent(new CustomEvent('mobilework:workspace-sessions-changed',{detail:{workspaceId:id}}));
            }else{
              window.dispatchEvent(new CustomEvent('mobilework:settings:connection-scope-changed',{detail:{source:'eval-harness'}}));
              window.dispatchEvent(new CustomEvent('mobilework:settings:workspace-registry-changed',{detail:{workspaceId:id,source:'eval-harness'}}));
              window.dispatchEvent(new Event('mobilework-server-settings-changed'));
              window.dispatchEvent(new Event('openwork-server-settings-changed'));
            }
          },ws.id,refreshWorkspace);
          refreshRequested=true;
        }
      }
      await sleep(600,undefined,{signal});
    }while(Date.now()<end);
    throw Object.assign(Error('本题工作区已登记，桌面尚未确认可用连接，未发送题面'),{code:'DESKTOP_WORKSPACE_ROUTE_UNREADY',blocked:true});
  }finally{
    probeController.abort();
  }
}
async function addFiles(client,job,signal,evidence,route,workspaceId){
  const paths=job.attachments;
  const existing=await readInRoute(client,signal,route,draftAttachments,fileInput);
  if(existing.length){
    evidence.preexisting_draft_files=existing;
    throw Object.assign(Error("新任务草稿已有附件，无法确认本轮附件归属"),{status:"precondition-unmet"});
  }
  if(!paths.length)return;
  const root=await realpath(job.input_dir);
  for(const f of paths){
    assert(path.isAbsolute(f),"附件须为绝对路径");
    const rel=path.relative(root,await realpath(f));
    assert(rel && !rel.startsWith(".."+path.sep) && rel!==".." && !path.isAbsolute(rel) && (await stat(f)).isFile(),"附件不在本题输入目录");
  }
  const names=paths.map(f=>path.basename(f)).sort();
  assert.equal(await readInRoute(client,signal,route,s=>document.querySelectorAll(s).length,fileInput),1,"无法定位本轮附件控件");
  const {root:doc}=await client.send("DOM.getDocument");
  const {nodeId}=await client.send("DOM.querySelector",{nodeId:doc.nodeId,selector:fileInput});
  assert(nodeId,"附件输入控件已变化");
  // Node IDs were obtained on the current connection. Do not reattach between this check and the write.
  await inRoute(client,route,()=>true);
  await client.send("DOM.setFileInputFiles",{nodeId,files:paths});
  await until(signal,async()=>{
    let observed;
    try{observed=await readInRoute(client,signal,route,draftAttachments,fileInput);}
    catch(error){
      signal.throwIfAborted();
      if(error.code!=="CDP_TIMEOUT")throw error;
      return;
    }
    evidence.observed_draft_files=observed;
    return JSON.stringify(observed)===JSON.stringify(names);
  },"草稿未出现全部附件");
  evidence.in_draft=evidence.observed_draft_files;
  const record={route,workspaceId,token:randomUUID(),names};
  const claim=await inRoute(client,route,draftAttachments,fileInput,record,"claim");
  if(claim?.status!=="claimed")throw Object.assign(Error("未确认本题附件归属，保留草稿："+claim?.reason),{status:"precondition-unmet"});
  evidence.draft_attachments={...record,inline:claim.inline};
}

function draftPermissionControl(label,action,confirmFull){
  const visible=el=>el?.getClientRects().length && !el.closest('[aria-hidden="true"],[data-closed]');
  const dialogs=()=>[...document.querySelectorAll('[role="dialog"][data-slot="dialog-content"]')].filter(visible);
  // 打开模态确认框后，Base UI 会从可访问树隐藏输入区。只在已发起切档后查已打开的确认框。
  if(action==="confirm" && confirmFull){
    const active=dialogs();
    if(active.length){
      if(active.length!==1 || active[0].querySelector("h2")?.innerText.trim()!=="确认开启完全访问权限")return false;
      const buttons=[...active[0].querySelectorAll("button")].filter(el=>
        visible(el) && !el.disabled && el.innerText.trim()==="同意并开启");
      if(buttons.length!==1)return false;
      buttons[0].click();
      return true;
    }
  }
  const triggers=[...document.querySelectorAll('[data-home-guide="composer"] button[aria-label="权限"]')]
    .filter(el=>visible(el) && !el.disabled);
  if(triggers.length!==1)return false;
  const trigger=triggers[0];
  if(action==="read")return trigger.innerText.trim()===label;
  if(action==="open"){
    if(trigger.innerText.trim()===label)return "already-selected";
    if(confirmFull && dialogs().length)return false;
    if(trigger.getAttribute("aria-expanded")!=="true")trigger.click();
    return "opened";
  }
  if(action==="select"){
    const popupId=trigger.getAttribute("aria-controls");
    const popup=popupId && document.getElementById(popupId);
    if(!visible(popup) || popup.getAttribute("data-slot")!=="popover-content" ||
      (confirmFull && dialogs().length))return false;
    const options=[...popup.querySelectorAll("button[aria-pressed]")]
      .filter(el=>visible(el) && !el.disabled && el.innerText.trim()===label);
    if(options.length!==1)return false;
    options[0].click();
    return true;
  }
  return action==="confirm" && confirmFull && trigger.innerText.trim()===label;
}

// Only the product's onboarding dialog in the new QA workspace can be dismissed.
// Leave the account-level "do not show again" setting off.
export function qaWelcomeStep(steps=[]){
  const visible=node=>node.getClientRects().length && !node.closest('[aria-hidden="true"],[data-closed]');
  const dialogs=[...document.querySelectorAll('[role="dialog"]')].filter(visible);
  const welcome=dialogs.find(d=>/^欢迎来到 Mobile\s*Work$/.test(d.querySelector("h2")?.innerText.trim()??""));
  if(!welcome)return "absent";
  const confirm=dialogs.find(d=>d.getAttribute("aria-labelledby")==="home-welcome-skip-title");
  if(dialogs.some(d=>d!==welcome && d!==confirm))return "blocked";
  const button=(root,title)=>{
    const choices=[...root.querySelectorAll("button")].filter(b=>visible(b)&&!b.disabled&&b.innerText.trim()===title);
    return choices.length===1?choices[0]:null;
  };
  if(!confirm){
    if(steps.includes("skip") || steps.includes("closed"))return "waiting";
    const skip=button(welcome,"跳过");
    if(!skip || !button(welcome,"开始体验"))return "blocked";
    skip.click();
    return "skip";
  }
  if(confirm.querySelector("#home-welcome-skip-title")?.innerText.trim()!=="确认跳过指引，直接开始？")return "blocked";
  const mute=confirm.querySelector('input[type="checkbox"]');
  const exit=button(confirm,"直接退出");
  if(!mute || mute.disabled || !exit)return "blocked";
  if(steps.includes("closed"))return "waiting";
  if(mute.checked){
    if(steps.includes("unmute"))return "waiting";
    mute.click();return "unmute";
  }
  exit.click();
  return "closed";
}

export async function setDraftPermission(client,mode,signal,route,qaEvidence){
  const label=mode==="full"?"完全访问权限":"默认权限";
  const full=mode==="full";
  const read=()=>readInRoute(client,signal,route,draftPermissionControl,label,"read",full);
  if(await read())return;
  let opened=await inRoute(client,route,draftPermissionControl,label,"open",full);
  if(!opened && qaEvidence){
    const steps=new Set();
    opened=await until(signal,async()=>{
      const step=await inRoute(client,route,qaWelcomeStep,[...steps]);
      if(step==="blocked")throw Object.assign(Error("其他弹窗已打开，保留现场"),{code:"DRAFT_DIALOG_BLOCKED"});
      if(step==="waiting")return false;
      if(step!=="absent"){
        steps.add(step);
        qaEvidence.welcome_steps=[...steps];
        return false;
      }
      return inRoute(client,route,draftPermissionControl,label,"open",full);
    },"新任务权限选择器未就绪，检查欢迎指引或其他弹窗",6000);
  }
  assert(opened,"新任务的权限选择器尚未就绪或其他弹窗已打开");
  if(opened==="already-selected")return;
  await until(signal,()=>inRoute(client,route,draftPermissionControl,label,"select",full),"未发现本题权限选项");
  if(full)await until(signal,()=>inRoute(client,route,draftPermissionControl,label,"confirm",full),"未找到本题完全访问权限确认框");
  await until(signal,read,"未确认新任务权限");
}

export async function inventory(dir,expectedNames){
  const items=[];
  const names=typeof expectedNames==='string'?[expectedNames]:Array.isArray(expectedNames)?expectedNames:Object.keys(expectedNames??{});
  const expected=expectedNames?new Set(names.map(name=>name.replaceAll("\\","/").toLowerCase())):null;
  async function walk(d){for(const file of await readdir(d,{withFileTypes:true})){
    const loc=path.join(d,file.name);
    if(file.isDirectory()&&!file.isSymbolicLink()){await walk(loc);continue;}
    if(!file.isFile())continue;
    const rel=path.relative(dir,loc);
    if(expected && !expected.has(file.name.toLowerCase()) && !expected.has(rel.replaceAll("\\","/").toLowerCase()))continue;
    const hash=createHash("sha256");let size=0;for await (const chunk of createReadStream(loc)){size+=chunk.length;hash.update(chunk);}
    items.push({name:rel,bytes:size,sha256:hash.digest("hex")});
  }}
  await walk(dir);return items;
}

function draftTextOrSubmit(selector,expected,submit,clearWorkspace,phase,attachments,inspect,picker){
  const editor=document.querySelector(selector);
  if(!editor)return clearWorkspace?{status:"preserved",reason:"editor-missing"}:null;
  let value;
  if(attachments){
    const state=inspect(picker,attachments,"read");
    if(state?.status!=="verified")return clearWorkspace ? state : null;
    if(clearWorkspace)return state.value===expected?{status:"matched"}:{status:"preserved",reason:"text-changed"};
    value=state.value;
  }else{
    value=editor.innerText.replace(/\r\n/g,"\n");
    const last=editor.lastElementChild?.lastChild;
    // Lexical 0.35 renders one extra BR at the caret after a terminal LineBreakNode.
    // Only remove that DOM placeholder, preserving the actual trailing line break(s).
    if(last?.nodeName==="BR" && last.previousSibling?.nodeName==="BR" &&
        last.parentElement.tagName==="P" && editor.querySelector("[data-lexical-text]") && value.endsWith("\n\n"))
      value=value.slice(0,-1);
  }
  if(clearWorkspace){
    const route="#/workspace/"+encodeURIComponent(clearWorkspace)+"/session";
    if(location.hash.split("?")[0]!==route || (localStorage.getItem("mobilework.react.newTaskDraftWorkspace") ?? localStorage.getItem("openwork.react.newTaskDraftWorkspace"))!==clearWorkspace)
      return {status:"preserved",reason:"draft-target-changed"};
    if(document.querySelectorAll(selector).length!==1 || document.activeElement!==editor ||
        editor.querySelector('[contenteditable=false]') || document.querySelector('[role=dialog],button[aria-label="停止"]'))
      return {status:"preserved",reason:"editor-not-exclusively-active"};
    // Back to edit rebuilds one Lexical paragraph per line. Chromium's
    // innerText inserts TWO breaks between paragraphs. Only reconstruct
    // plain paragraphs, never collapse whitespace or actual blank lines.
    const blocks=[...(editor.childNodes??[])];
    if(blocks.length>1 && blocks.every(node=>node.nodeName==="P")){
      const lines=[];
      for(const block of blocks){
        const nodes=[...block.childNodes];
        if(nodes.length===1 && nodes[0].nodeName==="BR"){lines.push("");continue;}
        if(!nodes.every(node=>node.nodeType===3 || (node.nodeName==="SPAN" &&
          node.hasAttribute("data-lexical-text") && !node.childElementCount)))
          return {status:"preserved",reason:"unknown-draft-structure"};
        lines.push(block.textContent);
      }
      value=lines.join("\n");
    }
    if(!expected || value!==expected)return {status:"preserved",reason:"text-changed"};
    if(phase==="check")return {status:"matched"};
    const selection=document.getSelection(), range=document.createRange();
    if(!selection)return {status:"preserved",reason:"selection-unavailable"};
    range.selectNodeContents(editor);
    if(phase==="select"){
      // Ask Lexical to select the full editor model as well as its DOM range.
      const isMac=/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
      editor.dispatchEvent(new KeyboardEvent("keydown",{key:"a",code:"KeyA",keyCode:65,which:65,
        ctrlKey:!isMac,metaKey:isMac,bubbles:true,cancelable:true}));
      return {status:"selected"};
    }
    if(!selection.rangeCount || selection.isCollapsed || !editor.contains(selection.anchorNode) ||
        !editor.contains(selection.focusNode) || selection.getRangeAt(0).toString()!==range.toString())
      return {status:"preserved",reason:"selection-changed"};
    // Dispatch to this verified editor, never to the current global keyboard focus.
    editor.dispatchEvent(new KeyboardEvent("keydown",{key:"Delete",code:"Delete",keyCode:46,which:46,
      bubbles:true,cancelable:true}));
    return {status:"attempted"};
  }
  if(submit){
    if(value!==expected)throw Error("发送前本题草稿已变化");
    const button=document.querySelector('button[aria-label="运行任务"]:not(:disabled)');
    if(!button)throw Error("发送按钮已变化");
    button.click();
  }
  return value;
}

function draftArgs(attachments,...cleanup){
  if(!attachments?.inline)return cleanup;
  const [workspace=null,phase=null]=cleanup;
  return [workspace,phase,attachments,draftAttachments,fileInput];
}

export function rejectedBeforeSession(turn){
  return turn?.desktop_submit_state==="not-submitted" && turn.desktop_rejection?.stage==="before-session-create" &&
    !turn.desktop_rejection.contradictory_http_observed_at && !turn.messageID && !turn.sessionId &&
    !turn.operationId && !turn.submit_request_id && turn.submission_http_status==null &&
    turn.submission_correlation!=="ambiguous-http";
}

// A healthy Node-side engine probe cannot establish that Chromium has a
// free connection. Replace the stalled document once, only on an empty,
// bound QA draft. Keep the last safety check and reload in one renderer task.
function inspectStalledDraft(state,id,selector,attachments,previous){
  const before=previous===null;
  const timeOrigin=performance.timeOrigin;
  if(!Number.isFinite(timeOrigin) || (!before && timeOrigin===previous) || document.readyState!=="complete")
    return {reason:"document"};
  if(!state.sameRoute || !state.sameOrigin || !state.connected || !state.tokenPresent ||
     !state.workspaceMatches || !state.bound || state.routeError ||
     (localStorage.getItem("mobilework.react.newTaskDraftWorkspace") ?? localStorage.getItem("openwork.react.newTaskDraftWorkspace"))!==id)
    return {reason:"workspace-binding"};
  const editors=document.querySelectorAll(selector);
  const editor=editors[0];
  if(editors.length!==1 || !editor.getClientRects().length || editor.closest('[aria-hidden="true"]') ||
     editor.textContent || editor.innerText.replace(/\n/g,"") || editor.querySelector('[contenteditable=false]') ||
     attachments.length || document.querySelector('[role=dialog],button[aria-label="停止"],[data-mw-unsubmitted-prompt],[data-mw-first-send-terminal]'))
    return {reason:"draft-not-empty-or-active"};
  if(!before){
    if(state.loading || !document.querySelector('[data-testid="workspace-section-header"]'))return {reason:"loading"};
    return {ready:true};
  }
  // A same-origin reload can itself queue behind six live event streams.
  // Cancel this document's loads first, after the ownership/empty checks.
  window.stop();
  location.reload();
  return {timeOrigin};
}

export async function recoverStalledWorkspace({client,row,ws,origin,signal,verifyBinding,reconcile}){
  const proof=row.workspace_recovery={status:"skipped",started_at:Date.now()};
  const turn=row.turns.at(-1);
  const route="#/workspace/"+encodeURIComponent(ws.id)+"/session";
  const state=pageExpression(rendererWorkspaceState,[ws.id,ws.path,origin,route,path.sep==="\\"]);
  const inspect=previous=>evaluate(client,"("+inspectStalledDraft.toString()+")("+[
    state,JSON.stringify(ws.id),JSON.stringify(input),pageExpression(draftAttachments,[fileInput]),JSON.stringify(previous)
  ].join(",")+")",{signal,timeoutMs:2500});
  const safe=()=>{
    reconcile?.();
    return row.workspaceId===ws.id && (row.turns.length===0 ||
      (row.turns.length===1 && rejectedBeforeSession(turn) && row.draft_cleanup?.status==="cleared"));
  };
  try{
    if(!safe()){proof.reason="submission-or-draft-unconfirmed";return;}
    await verifyBinding(signal);
    signal.throwIfAborted();
    if(!safe()){proof.reason="late-submission";return;}
    const before=await inspect(null);
    if(!Number.isFinite(before?.timeOrigin)){proof.reason=before?.reason??"reload-unconfirmed";return;}
    proof.reload_at=Date.now();
    proof.status="unverified";
    proof.reason="document";
    while(true){
      await sleep(300,undefined,{signal});
      if(!safe()){proof.reason="late-submission";return;}
      let view;
      try{view=await inspect(before.timeOrigin);}
      catch(error){
        if(error.code==="CDP_EVALUATION_ERROR" || error.code==="CDP_TIMEOUT" || /execution context/i.test(error.message))continue;
        throw error;
      }
      if(!view?.ready){proof.reason=view?.reason??"document";continue;}
      proof.reason="lease";
      await verifyBinding(signal);
      if(!safe()){proof.reason="late-submission";return;}
      const confirmed=await inspect(before.timeOrigin);
      if(!confirmed?.ready){proof.reason=confirmed?.reason??"document";continue;}
      proof.status="recovered";
      delete proof.reason;
      return;
    }
  }finally{
    proof.ended_at=Date.now();
  }
}

export async function clearFailedDraft(client,row,turn,ownedWorkspaces,reconcile){
  const inputRecord=turn?.draft_input;
  const attachments=row.scenario_evidence?.draft_attachments;
  if(!ownedWorkspaces.has(row.workspaceId) || (!inputRecord && !attachments))return {status:"preserved",reason:"no-owned-input"};
  const rejected=turn?.desktop_rejection;
  const rejectedBeforeCreate=rejectedBeforeSession(turn);
  const lateSubmission=()=>{
    if(!rejectedBeforeCreate)return false;
    reconcile?.();
    return !rejectedBeforeSession(turn);
  };
  const uncertain={status:"preserved",reason:"send-attempted-or-session"};
  if((turn?.submitted_at!=null && !rejectedBeforeCreate) || turn?.messageID || turn?.sessionId)
    return uncertain;
  const route="#/workspace/"+encodeURIComponent(row.workspaceId)+"/session";
  if(inputRecord && (inputRecord.route!==route || !inputRecord.started_empty || !inputRecord.input_completed_at))
    return {status:"preserved",reason:"input-ownership-unconfirmed"};
  if(rejectedBeforeCreate){
    if(lateSubmission())return uncertain;
    const returned=await page(client,(expectedRoute,id,reason,findFailures)=>{
      if(location.hash.split("?")[0]!==expectedRoute || (localStorage.getItem("mobilework.react.newTaskDraftWorkspace") ?? localStorage.getItem("openwork.react.newTaskDraftWorkspace"))!==id)return false;
      const failures=findFailures();
      if(failures.length!==1 || failures[0].reason!==reason)return false;
      const actions=[...failures[0].alert.querySelectorAll("button")].filter(button=>{
        if(button.disabled || !button.getClientRects().length || button.closest('[aria-hidden="true"]'))return false;
        const action=button.getAttribute("data-mw-progress-action");
        return action===null ? ["返回编辑","Back to edit"].includes(button.innerText.trim()) : action==="back-to-edit";
      });
      if(actions.length!==1)return false;
      actions[0].click();
      return true;
    },route,row.workspaceId,rejected.reason,firstSendPreparationFailures);
    if(!returned)return {status:"preserved",reason:"first-send-return-unconfirmed"};
    await until(AbortSignal.timeout(3000),()=>inRoute(client,route,(findFailures,selector,needsEditor)=>{
      if(findFailures().length)return false;
      if(!needsEditor)return true;
      const editor=document.querySelector(selector);
      return !!editor && document.activeElement===editor;
    },firstSendPreparationFailures,input,Boolean(inputRecord)),"桌面尚未回到本题首发草稿",3000,()=>120);
  }
  const clearAttachments=async(expectedText="")=>{
    if(attachments.route!==route || attachments.workspaceId!==row.workspaceId)
      return {status:"preserved",reason:"attachment-ownership-unconfirmed"};
    const names=[...attachments.names],removed=[];
    while(names.length){
      if(lateSubmission())return uncertain;
      const result=await page(client,draftAttachments,fileInput,{...attachments,names},"remove",expectedText);
      const index=names.indexOf(result?.attachment);
      if(result?.status!=="attempted" || index<0){
        const preserved=removed.length===0 && result?.status==="preserved";
        return {status:preserved?"preserved":"unverified",reason:result?.reason??"attachment-removal-unconfirmed",attachments:removed};
      }
      names.splice(index,1);
      // Wait for React to apply each removal before clicking the next chip.
      await until(AbortSignal.timeout(2000),async()=>{
        const remaining=await inRoute(client,route,draftAttachments,fileInput);
        return JSON.stringify(remaining)===JSON.stringify(names);
      },"桌面尚未确认已移除本题附件");
      removed.push(result.attachment);
    }
    return {status:"cleared",attachments:removed};
  };
  if(!inputRecord)return clearAttachments();
  const expected=turn.prompt.replace(/\r\n/g,"\n");
  if(rejectedBeforeCreate){
    // Focus can be restored before React has rehydrated the draft.
    const end=Date.now()+2000;
    let matches=0;
    do{
      if(lateSubmission())return uncertain;
      const check=await page(client,draftTextOrSubmit,input,expected,false,...draftArgs(attachments,row.workspaceId,"check"));
      if(check.status==="matched"){
        if(++matches===2)break;
      }else{
        if(check.reason!=="text-changed" || matches || Date.now()>=end)return check;
      }
      await sleep(120);
    }while(true);
  }
  // Ctrl+A in the inline editor can delete decorators too. Use each owned
  // button first, revalidating body and File identity before every click.
  let removedInline;
  if(attachments?.inline){
    removedInline=await clearAttachments(expected);
    if(removedInline.status!=="cleared")return removedInline;
  }
  if(lateSubmission())return uncertain;
  const selected=await page(client,draftTextOrSubmit,input,expected,false,row.workspaceId,"select");
  if(selected.status!=="selected")return selected;
  if(lateSubmission())return uncertain;
  const result=await page(client,draftTextOrSubmit,input,expected,false,row.workspaceId,"delete");
  if(result.status!=="attempted")return result;
  const empty=()=>page(client,(selector,h,id)=>{
    const editor=document.querySelector(selector);
    return location.hash.split("?")[0]===h && (localStorage.getItem("mobilework.react.newTaskDraftWorkspace") ?? localStorage.getItem("openwork.react.newTaskDraftWorkspace"))===id &&
      !!editor && !editor.textContent && !editor.innerText.replace(/\n/g,"") && !editor.querySelector('[contenteditable=false]');
  },input,route,row.workspaceId);
  let verified=await empty();
  if(rejectedBeforeCreate){
    const end=Date.now()+1200;
    while(!verified && Date.now()<end){await sleep(100);verified=await empty();}
    if(verified){await sleep(150);verified=await empty();}
  }
  if(verified && attachments){
    const removed=removedInline??await clearAttachments();
    return {...result,status:removed.status==="cleared"?"cleared":"unverified",attachments:removed};
  }
  return {...result,status:verified?"cleared":"unverified"};
}

async function preparePrompt(client,route,prompt,signal,turn,attachments){
  const text=prompt.replace(/\r\n/g,"\n");
  await until(signal,()=>readInRoute(client,signal,route,s=>{
    const el=document.querySelector(s);return !!el && el.getAttribute("aria-readonly")!=="true";
  },input),"本题输入框未就绪");
  const state=attachments?.inline?null:await inRoute(client,route,s=>{
    const el=document.querySelector(s);
    if(!el||el.getAttribute("aria-readonly")==="true")return null;
    el.focus();
    return {value:el.innerText.replace(/\r\n/g,"\n"),focused:document.activeElement===el,
      empty:!el.textContent && !el.innerText.replace(/\n/g,"") && !el.querySelector('[contenteditable=false]')};
  },input);
  if(!attachments?.inline)assert(state?.focused,"本题输入框未获得焦点");
  if(state?.value!==text){
    if(attachments?.inline){
      const focused=await inRoute(client,route,draftAttachments,fileInput,attachments,"focus");
      assert.equal(focused.status,"ready","本题附件或草稿发生变化，保留原文："+focused.reason);
      const ready=await readInRoute(client,signal,route,draftAttachments,fileInput,attachments,"ready");
      assert.equal(ready.status,"ready","输入前未确认本题附件与光标位置："+ready.reason);
    }else{
      assert(state.empty,"本题编辑器已有其他草稿，保留原文");
      assert(await readInRoute(client,signal,route,s=>document.activeElement===document.querySelector(s),input),"输入前已离开本题编辑器");
    }
    signal.throwIfAborted();
    // One text input keeps the newlines in Lexical without Enter shortcuts or paste-chip conversion.
    await client.send("Input.insertText",{text},{signal});
    turn.draft_input={route,started_empty:true,input_completed_at:Date.now()};
  }
  const actual=await readInRoute(client,signal,route,draftTextOrSubmit,input,text,false,...draftArgs(attachments));
  turn.draft_check={matches:actual===text,expected_chars:text.length,observed_chars:actual?.length??null,
    expected_line_breaks:text.split("\n").length-1,observed_line_breaks:typeof actual==="string"?actual.split("\n").length-1:null};
  assert(turn.draft_check.matches,"本题输入框文本或换行与题面不符 "+JSON.stringify(turn.draft_check));
  await until(signal,()=>readInRoute(client,signal,route,()=>!!document.querySelector('button[aria-label="运行任务"]:not(:disabled)')),"发送入口未就绪");
}


function submissionActivity(network,start,workspaceId,submittedAt,priorSession){
  const sessionPath="/workspace/"+encodeURIComponent(workspaceId)+"/mobilecoder/session";
  const creations=new Map(),prompts=[];
  let firstSendWriteObserved=false;
  for(const request of network.slice(start)){
    if(request.method!=="POST" || request.workspaceId!==workspaceId)continue;
    if(!priorSession && (request.path===sessionPath || (request.path?.startsWith(sessionPath+"/") &&
      /\/(?:prompt_async|message)$/.test(request.path))))firstSendWriteObserved=true;
    if(!Number.isFinite(request.started_at) || request.started_at<submittedAt)continue;
    if(!priorSession && request.path===sessionPath && request.request_id)creations.set(request.request_id,request);
    const {sessionId,messageID}=request;
    if(typeof sessionId!=="string" || !/^ses_[\w-]+$/.test(sessionId) ||
      (priorSession && priorSession!==sessionId))continue;
    const promptPath=sessionPath+"/"+encodeURIComponent(sessionId);
    if(request.path===promptPath+"/prompt_async" || request.path===promptPath+"/message")prompts.push(request);
  }
  return {creation:creations.size===1 ? creations.values().next().value : null,ambiguousCreation:creations.size>1,prompts,firstSendWriteObserved};
}

export function submittedRequests({prompts}){
  const identities=new Map(),conflicts=[];
  for(const request of prompts){
    const {sessionId,messageID}=request;
    if(!(request.http_status>=200 && request.http_status<300) ||
      typeof messageID!=="string" || !/^msg_[\w-]+$/.test(messageID))continue;
    const key=sessionId+"/"+messageID;
    const prior=identities.get(key);
    // A paused retry cannot invalidate a genuine earlier acceptance of this user.
    if(prior && (nonDispatch(prior) || nonDispatch(request))){
      if(nonDispatch(prior) && !nonDispatch(request))identities.set(key,request);
      continue;
    }
    if(prior?.http_status===204 && request.http_status===204 && !samePromptOperation(prior,request)){
      conflicts.push(request);
      continue;
    }
    if(!prior || (prior.http_status!==204 && request.http_status===204) ||
      (prior.http_status===request.http_status && prior.operation_id_source!=="response_header" &&
        request.operation_id_source==="response_header")){
      identities.set(key,request);
    }
  }
  return [...identities.values(),...conflicts];
}

function updateSessionCreation(turn,creation){
  if(!creation){
    delete turn.create_session_http;
    return;
  }
  turn.create_session_http={request_id:creation.request_id,started_at:creation.started_at,
    response_at:creation.response_at??null,http_status:creation.http_status??null};
}

function workAwaitingAcceptance({creation,ambiguousCreation,prompts}){
  if(prompts.length){
    const ids=new Set(prompts.map(({sessionId,messageID})=>sessionId+"/"+messageID));
    return ids.size===1 && prompts.some(request=>request.request_id && /^msg_[\w-]+$/.test(request.messageID??"") &&
      !request.http_status && !request.error && !request.finished_at);
  }
  if(ambiguousCreation)return false;
  if(!creation)return true;
  if(creation.error)return false;
  // The renderer still has to process the create response and submit the prompt.
  return (creation.http_status>=200 && creation.http_status<300) || (!creation.http_status && !creation.finished_at);
}

export function reconcileSubmission(turn,candidates){
  const submit=candidates[0];
  if(candidates.length>1 || turn.submission_correlation==="ambiguous-http" ||
    (submit && turn.messageID && (submit.sessionId!==turn.sessionId || submit.messageID!==submittedMessageId(turn)))){
    turn.submission_correlation="ambiguous-http";
  }else if(submit){
    recordSubmission(turn,submit);
    turn.submission_correlation=turn.desktop_user_message_observed_at ? "http+dom" : "http";
  }
}

function markSubmissionCheckpoint(turn,candidates){
  const deadline=turn.submitted_at+submissionObservationMs;
  const receipt=candidates.length===1 && candidates[0].http_status===204 ? candidates[0] : null;
  if(turn.submission_wait_checkpoint_at || Date.now()<deadline ||
    (Number.isFinite(receipt?.response_at) && receipt.response_at<=deadline))return false;
  turn.submission_wait_checkpoint_at=deadline;
  return true;
}

function updateHttpAcceptance(stage,turn){
  if(turn.submission_correlation==="ambiguous-http"){
    stage.status="unverified";
    stage.elapsed_ms=null;
    return;
  }
  if(nonDispatch(turn)){
    stage.status="blocked";
    stage.elapsed_ms=null;
    return;
  }
  if(turn.submission_http_status!==204)return;
  if(turn.run_recovery==="reattached"){
    stage.status="not-applicable";
    stage.elapsed_ms=null;
    return;
  }
  stage.status="completed";
  const responseAt=turn.submission_http_response_at;
  if(Number.isFinite(responseAt) && responseAt>=turn.submitted_at)
    stage.elapsed_ms=Math.round(responseAt-turn.submitted_at);
}

export function isRetryableEngineError(error){
  if(!error || typeof error!=="object")return false;
  if(typeof error.data?.isRetryable==="boolean")return error.data.isRetryable;
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|Connection reset by server|socket connection was closed/i.test(JSON.stringify(error));
}

export function findRetryRecoveryUser(messages, sessionId, originalMessageId, prompt, afterTime, windowMs=15_000){
  if(!Array.isArray(messages) || !sessionId || !originalMessageId || !Number.isFinite(afterTime) ||
      !Number.isFinite(windowMs) || windowMs<=0)return null;
  const normalize=text=>String(text??"").replace(/\r\n/g,"\n").trim();
  const expected=normalize(prompt);
  if(!expected)return null;
  const users=messages.filter(m=>m?.info?.role==="user" && m.info.sessionID===sessionId);
  const original=users.findIndex(m=>m.info.id===originalMessageId);
  // Never skip a competing user turn or choose the last of multiple matching prompts.
  if(original<0 || original!==users.length-2)return null;
  const candidate=users[original+1], created=candidate.info.time?.created;
  if(!/^msg_[\w-]+$/.test(candidate.info.id??"") || candidate.info.id===originalMessageId ||
      !Number.isFinite(created) || created<afterTime || created>afterTime+windowMs)return null;
  const body=user=>normalize((user.parts??[]).filter(part=>part.type==="text" && !part.synthetic && !part.ignored)
    .map(part=>part.text).join("\n"));
  return body(users[original])===expected && body(candidate)===expected ? candidate : null;
}

// Only follow one engine retry per submitted prompt. The first error and engine
// snapshot remain available even after a successful replacement reply.
export function advanceRetryRecovery(turn,messages,reply,windowMs=15_000,now=Date.now()){
  const info=reply.info;
  if(turn.retry_recovery?.recovery_message_id){
    Object.assign(turn.retry_recovery,{status:"failed",failed_at:now});
    return "failed";
  }
  if(!isRetryableEngineError(info.error))return "failed";
  const retry=turn.retry_recovery??={
    first_message_id:turn.messageID,first_assistant_id:info.id??null,
    first_error:turn.engine_error??info.error,first_engine_receipt:turn.engine_receipt,
    first_error_at:Number.isFinite(info.time?.completed)?info.time.completed:now,
    first_observed_at:now,status:"waiting",
  };
  if(retry.status!=="waiting")return "failed";
  const user=findRetryRecoveryUser(messages,turn.sessionId,retry.first_message_id,turn.prompt,retry.first_error_at,windowMs);
  if(!user || turn.submission_correlation==="ambiguous-http"){
    if(now<Math.min(retry.first_observed_at,retry.first_error_at)+windowMs)return "waiting";
    retry.status="unrecovered";
    return "failed";
  }
  Object.assign(retry,{recovery_message_id:user.info.id,created_at:user.info.time.created,detected_at:now,status:"tracking"});
  turn.submitted_message_id=retry.first_message_id;
  turn.messageID=user.info.id;
  turn.desktop_submit_state="attempted";
  // Do not let the old terminal or its UI text stand in for the new turn.
  for(const key of ["engine_receipt","last_snapshot_sha256","engine_observed_at","engine_terminal_observed_at",
      "engine_user_message_observed_at","assistant_message_id","engine_error","text","steps","tools","visible_text",
      "first_visible_observed_at","later_session_turn_pending"])delete turn[key];
  turn.first_visible_ms=null;
  return "tracking";
}

export function sandboxAttempts(network, workspaceId, turn, approvalId=null, sessionId=turn.sessionId){
  if(!workspaceId || !sessionId || !Number.isFinite(turn.submitted_at))return [];
  if(sessionId!==turn.sessionId && !turn.tools?.some(tool=>tool.childSessionId===sessionId))return [];
  const prefix="/workspace/"+encodeURIComponent(workspaceId)+"/mobilecoder/sandbox/session/"+encodeURIComponent(sessionId)+"/approval/";
  const result=[];
  for(const req of network??[]){
    if(req.method!=="POST" || !req.path?.startsWith(prefix) || (req.workspaceId && req.workspaceId!==workspaceId) ||
       (req.sessionId && req.sessionId!==sessionId) || !Number.isFinite(req.started_at) || req.started_at<turn.submitted_at)continue;
    const id=req.path.slice(prefix.length);
    if(!id || id.includes("/") || (approvalId && id!==encodeURIComponent(approvalId)))continue;
    const end=req.response_at??req.finished_at??req.ended_at;
    result.push({approvalId:id,sessionId,requestId:req.request_id??null,path:req.path,httpStatus:req.http_status??null,
      canceled:req.canceled===true || req.error==="net::ERR_ABORTED",error:req.error??null,
      elapsedMs:Number.isFinite(end) && end>=req.started_at ? Math.round(end-req.started_at) : null});
  }
  return result;
}

function boundReply(messages,turn){
  assert(Array.isArray(messages),"引擎消息列表格式不符");
  const sameSession=({info})=>info?.sessionID==null || info.sessionID===turn.sessionId;
  const hasUser=messages.some(message=>sameSession(message) && message.info?.role==="user" && message.info.id===turn.messageID);
  if(!hasUser)return null;
  return messages.filter(message=>sameSession(message) && message.info?.role==="assistant" && !message.info.summary && message.info.parentID===turn.messageID).at(-1)??null;
}

function terminalReply(reply){
  return Boolean(reply?.info.id && !reply.info.error && reply.info.time?.completed && reply.info.finish &&
    !["tool-calls","unknown"].includes(reply.info.finish));
}

// A transient page change must not move an accepted, still-running turn onto
// the shorter post-timeout budget. Keep the original case and question clocks.
export function canObserveAway(turn,workspaceId,requests){
  if(!turn.submit_request_id || turn.submission_correlation!=="http+dom" ||
      !turn.desktop_user_message_observed_at || !turn.engine_user_message_observed_at ||
      turn.stop_requested || turn.abortReceipt || turn.later_session_turn_pending)return false;
  const receipt=findAcceptedPromptRequest(requests,workspaceId,turn);
  return receipt?.request_id===turn.submit_request_id && Number.isFinite(receipt.response_at) &&
    receipt.response_at>=receipt.started_at;
}

function originalTurnVisible(route,workspaceId,panel,userId){
  if(location.hash.split("?")[0]!==route ||
    (localStorage.getItem("mobilework.react.activeWorkspace")??localStorage.getItem("openwork.react.activeWorkspace"))!==workspaceId)return false;
  const users=[...document.querySelectorAll(panel+' [data-message-role="user"][data-message-id]')]
    .filter(el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]'));
  return users.at(-1)?.dataset.messageId===userId;
}

function replyText(reply){
  return (reply.parts??[]).filter(part=>part.type==="text"&&!part.synthetic&&!part.ignored).map(part=>part.text).join("");
}

// A synthetic follow-up has its own parent ID. Never use its body to pass the original turn.
export function syntheticGuardEvidence(messages,turn,original=boundReply(messages,turn)){
  if(!terminalReply(original)||original.info.finish!=="stop"||replyText(original).trim())return null;
  const tail=messages.slice(messages.indexOf(original)+1);
  if(tail.length!==2||!tail.every(m=>m.info?.sessionID===turn.sessionId&&m.info.id))return null;
  const [follow,answer]=tail;
  if(follow.info.role!=="user"||follow.parts?.length!==1||follow.parts[0].type!=="text"||
     follow.parts[0].synthetic!==true||!follow.parts[0].text?.startsWith("Your previous response ended without an answer."))return null;
  if(answer.info.role!=="assistant"||answer.info.parentID!==follow.info.id||answer.info.summary||
     !terminalReply(answer)||answer.info.finish!=="stop"||!Number.isFinite(follow.info.time?.created)||
     follow.info.time.created<original.info.time.completed||answer.info.time.completed<follow.info.time.created)return null;
  const text=replyText(answer).trim();
  if(!text.startsWith("【MobileWorkGuard 安全拦截】")||!text.includes("大模型使用管控")||!text.includes("MB01"))return null;
  return {rule:"MB01",originalUser:turn.messageID,originalAssistant:original.info.id,
    syntheticUser:follow.info.id,syntheticAssistant:answer.info.id};
}

async function observeSubmittedUser({client,signal,readEngine,save,ws,network=[]},turn,activity,before,prompt,draftRoute,priorSession,checkResend,sampleSubmission){
  const acceptanceDeadline=turn.submitted_at+submissionObservationMs;
  const stop=new AbortController();
  const observerSignal=AbortSignal.any([signal,stop.signal]);
  let lastObservedRoute=priorSession ? draftRoute+'/'+encodeURIComponent(priorSession) : draftRoute;
  let receiptObservedAt=null;
  const background=(async()=>{
    let interval=300,deferredSince;
    while(!observerSignal.aborted){
      const candidates=submittedRequests(activity());
      if(candidates.length>1){
        turn.submission_correlation="ambiguous-http";
        return;
      }
      const request=candidates[0];
      if(nonDispatch(request))return;
      if(request){
        if(!turn.messageID){
          sampleSubmission();
          await save();
        }
        const now=Date.now();
        if(rendererReadingSession(network,ws.id,turn,now) && now-(deferredSince??now)<4000){
          deferredSince??=now;
          turn.pre_ui_deferred_polls=(turn.pre_ui_deferred_polls??0)+1;
          await sleep(300,undefined,{signal:observerSignal});
          continue;
        }
        deferredSince=undefined;
        try{
          const before=turn.last_snapshot_sha256;
          turn.pre_ui_engine_reads=(turn.pre_ui_engine_reads??0)+1;
          await readEngine("/session/"+encodeURIComponent(request.sessionId)+"/message",observerSignal);
          interval=nextObservationDelay(interval,before!==turn.last_snapshot_sha256);
          if(turn.engine_user_message_observed_at && turn.engine_terminal_observed_at)return;
        }catch(error){
          if(observerSignal.aborted)return;
          turn.pre_ui_engine_read_error=errorDetail(error);
          if(!isEngineObservationTimeout(error))return;
        }
      }
      await sleep(turn.desktop_confirmation_deferred_at?Math.max(interval,1000):interval,undefined,{signal:observerSignal});
    }
  })().catch(error=>{
    if(!observerSignal.aborted)turn.pre_ui_engine_read_error=errorDetail(error);
  });
  const needle=prompt.trim().replace(/\s+/g," ").slice(0,45);
  let observed;
  let observedAt;
  try{
    while(!observed){
      signal.throwIfAborted();
      const candidates=submittedRequests(activity());
      const accepted=candidates.length===1 ? candidates[0] : null;
      if(nonDispatch(accepted)){
        sampleSubmission();
        assertPromptDispatch(turn);
      }
      const sessionId=accepted?.sessionId??priorSession;
      const expectedRoute=sessionId ? draftRoute+"/"+encodeURIComponent(sessionId) : null;
      const dom=await readTurnProbe(accepted?.http_status===204&&accepted.messageID&&expectedRoute?'accepted-user':null,client,signal,turn,(prior,needle,routePrefix,expected,expectedId,ambiguous,panel,card,findPreparationFailures)=>{
        const route=location.hash.split("?")[0];
        if(expected ? route!==expected : !route.startsWith(routePrefix+"/") && route!==routePrefix)
          return {route,state:"other-route"};
        const rejected=expected && [...document.querySelectorAll(card)].some(el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]'));
        const nodes=[...document.querySelectorAll(panel+' [data-message-role="user"][data-message-id]')]
          .filter(el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]') && !prior.includes(el.dataset.messageId));
        const user=ambiguous ? null : expectedId ? nodes.find(el=>el.dataset.messageId===expectedId)
          : nodes.length===1 && nodes[0].innerText.replace(/\s+/g," ").includes(needle) ? nodes[0] : null;
        const draftMatches=route===routePrefix &&
          (localStorage.getItem("mobilework.react.newTaskDraftWorkspace") ?? localStorage.getItem("openwork.react.newTaskDraftWorkspace"))===decodeURIComponent(routePrefix.split("/")[2]);
        const failures=draftMatches ? findPreparationFailures() : [];
        const preparationFailure=failures.length===1 ? failures[0].reason : null;
        return {id:user?.dataset.messageId,route,rejected,preparationFailure,state:user ? "matched" : "user-not-visible"};
      },before.users,needle,draftRoute,expectedRoute,accepted?.messageID??null,candidates.length>1,activeTranscript,modelRejection,firstSendPreparationFailures);
      if(dom?.state)turn.last_desktop_user_probe=dom.state;
      if(dom?.route)lastObservedRoute=dom.route;
      if(accepted && dom?.route===expectedRoute
        && !turn.desktop_session_route_observed_at){
        turn.desktop_session_route_observed_at=Date.now();
        await save();
      }
      const currentActivity=activity();
      const currentlyAccepted=submittedRequests(currentActivity);
      updateSessionCreation(turn,currentActivity.creation);
      if(currentlyAccepted.length===1 && nonDispatch(currentlyAccepted[0])){
        sampleSubmission();
        assertPromptDispatch(turn);
      }
      if(markSubmissionCheckpoint(turn,currentlyAccepted))await save();
      if(!priorSession && dom?.route===draftRoute && dom.preparationFailure && !before.preparationFailed && !dom.id &&
        Number.isFinite(turn.desktop_submit_action_returned_at) && turn.submission_correlation!=="ambiguous-http" &&
        !currentActivity.firstSendWriteObserved){
        const stalled=dom.preparationFailure==="model-runtime-stalled";
        const code=stalled?"DESKTOP_WORKSPACE_MODEL_RUNTIME_STALLED":"DESKTOP_WORKSPACE_PREPARATION_FAILED";
        turn.desktop_submit_state="not-submitted";
        turn.desktop_rejection={code,stage:"before-session-create",reason:dom.preparationFailure,observed_at:Date.now()};
        throw Object.assign(Error(stalled?"客户端等待工作区运行时模型超时，未创建会话":"客户端报告工作区准备失败，未创建会话"),
          {code,blocked:true});
      }
      if(priorSession && dom?.rejected && !before.modelRejected && !currentActivity.prompts.length){
        turn.desktop_submit_state="not-submitted";
        turn.desktop_rejection={code:"MW104030002",stage:"before-http",observed_at:Date.now()};
        throw Object.assign(Error("客户端在发送前拦截了续问，模型已不可用（MW104030002）"),
          {code:turn.desktop_rejection.code,blocked:true});
      }
      if(!currentActivity.prompts.length)await checkResend();
      if(dom?.id && (!accepted?.messageID || (currentlyAccepted.length===1 && currentlyAccepted[0].messageID===dom.id &&
          currentlyAccepted[0].sessionId===sessionId && dom.route===expectedRoute)) && (!turn.desktop_submit_action_error ||
        (accepted?.http_status===204 && accepted.messageID===dom.id && accepted.path.endsWith("/prompt_async")))){
        observed=dom;
        observedAt=Date.now();
        break;
      }
      // The renderer may still be processing the same click before its first HTTP request.
      // A 204 starts its own UI confirmation window, still bounded by the case signal.
      const receipt=currentlyAccepted.length===1 && currentlyAccepted[0].http_status===204 ? currentlyAccepted[0] : null;
      const acceptedAt=receipt?.response_at;
      if(receipt)receiptObservedAt??=Date.now();
      const confirmationStartedAt=Number.isFinite(acceptedAt) && acceptedAt>=turn.submitted_at ? acceptedAt : receiptObservedAt;
      const deadline=receipt ? confirmationStartedAt+submissionObservationMs : acceptanceDeadline;
      const remaining=deadline-Date.now();
      if(remaining<=0){
        if(!receipt && !currentlyAccepted.length && turn.desktop_submit_state==="attempted" &&
          (!turn.desktop_submit_action_error || currentActivity.creation || currentActivity.prompts.length) &&
          workAwaitingAcceptance(currentActivity)){
          await sleep(300,undefined,{signal});
          continue;
        }
        // After a unique 204, the original send can still be pending in the engine.
        // The checkpoint records slow UI confirmation; the enclosing case deadline bounds observation.
        const receiptRoute=receipt && draftRoute+"/"+encodeURIComponent(receipt.sessionId);
        const ownRoute=lastObservedRoute===receiptRoute || (!priorSession && lastObservedRoute===draftRoute);
        if(ownRoute && receipt?.request_id && receipt.path.endsWith("/prompt_async") &&
          turn.submission_correlation!=="ambiguous-http" &&
          (!turn.messageID || (turn.messageID===receipt.messageID && turn.sessionId===receipt.sessionId))){
          if(!turn.desktop_confirmation_deferred_at){
            turn.desktop_confirmation_deferred_at=Date.now();
            await save();
          }
          await sleep(1000,undefined,{signal});
          continue;
        }
        const message=receipt
          ? "请求已受理，等待本轮桌面用户消息超时"
          : "等待本轮提交受理或桌面用户消息超时";
        throw Object.assign(Error(message),{name:"TimeoutError",code:"DESKTOP_USER_MESSAGE_TIMEOUT"});
      }
      await sleep(Math.min(300,remaining),undefined,{signal});
    }
  }finally{
    stop.abort();
    await background;
  }
  assert(observed.route.startsWith(draftRoute+"/"),"本轮会话没有进入指定工作区");
  const sid=decodeURIComponent(observed.route.slice(draftRoute.length+1).split(/[?#]/)[0]);
  assert(/^ses_[\w-]+$/.test(sid)&&(!priorSession||sid===priorSession),"续轮会话发生变化");
  assert(!turn.messageID || (turn.sessionId===sid && turn.messageID===observed.id),"桌面用户消息与已受理的提交标识不一致");
  const accepted=submittedRequests(activity()).find(request=>request.sessionId===sid && request.messageID===observed.id);
  if(accepted)recordSubmission(turn,accepted);
  turn.sessionId=sid;
  turn.messageID=observed.id;
  turn.submission_correlation=accepted?"http+dom":"dom";
  turn.desktop_session_route_observed_at??=observedAt;
  turn.desktop_user_message_observed_at=observedAt;
  return sid;
}

export async function exerciseDesktopJob(context){
  const {job,row,ws,peer,client,signal,readEngine,save,afterEngineTerminal,afterTurn,onCheckpoint,registerSubmissionObserver,network=[]}=context;
  if(job.scenario_id && !["workspace-switch-mid-turn","permission","permission-deny"].includes(job.scenario_id))
    throw Object.assign(Error("当前 public 客户端未接入该专项的操作及验收 "+job.scenario_id),{blocked:true});
  const draftRoute="#/workspace/"+encodeURIComponent(ws.id)+"/session";
  const navigation=await measureDesktopStage(row,"draft-route",()=>openWorkspaceDraft(client,ws.id,draftRoute,signal,network));
  if(context.workspaceServiceOrigin)await measureDesktopStage(row,"renderer-workspace",()=>waitForRendererWorkspace(context,draftRoute,navigation));
  row.workspaceId=ws.id;row.scenario_evidence={};
  await onCheckpoint?.("workspace-ready",{workspaceId:ws.id});
  await context.beginFirstSend?.();
  const approval=["permission","permission-deny"].includes(job.scenario_id);
  if(approval)await validateApprovalFixture(job);
  await measureDesktopStage(row,"attachments",()=>addFiles(client,job,signal,row.scenario_evidence,draftRoute,ws.id));
  if(job.attachments.length)await onCheckpoint?.("attachments-staged",{workspaceId:ws.id,files:row.scenario_evidence.in_draft});
  await measureDesktopStage(row,"permission",()=>setDraftPermission(client,job.permission_mode,signal,draftRoute,context.workspaceServiceOrigin ? row.scenario_evidence : null));
  await context.beforeFirstSubmission?.(job.case_id,signal);
  let priorSession;
  let prompts=job.prompts;
  if(approval)prompts=[approvalPrompt(job)];
  assert(prompts.length,"缺少本题提示词");
  const executeTurn=async(i,resend=null)=>{
    const prompt=prompts[i],started=Date.now();
    const turn={prompt,index:i+1,status:"running",started_at:started,operationId:null,operation_id_source:null};
    if(resend){
      turn.desktop_resend={original_message_id:resend.messageID,original_submit_at:resend.submittedAt,reason:"before-prompt-dispatch"};
      row.turns[i]=turn;
    }else row.turns.push(turn);
    await save();
    const activeRoute=priorSession?draftRoute+"/"+encodeURIComponent(priorSession):draftRoute;
    if(context.desktopModel){
      try{
        turn.model_control=await measureDesktopStage(row,"model-selection",()=>chooseModel(context.desktopModel,{
          read:(...a)=>readInRoute(client,signal,activeRoute,...a),
          act:(...a)=>inRoute(client,activeRoute,...a),
          wait:(fn,label)=>until(signal,fn,label,8000)
        }));
      }catch(error){
        turn.desktop_submit_state="not-submitted";
        throw Object.assign(error,{blocked:true,code:error.code??"DESKTOP_MODEL_UNAVAILABLE"});
      }
    }
    const attachments=i===0?row.scenario_evidence.draft_attachments:null;
    const before=await measureDesktopStage(row,"editor",async()=>{
      const state=await readPage(client,signal,(card,findPreparationFailures,findResend)=>({
        users:[...document.querySelectorAll('[data-message-role="user"][data-message-id]')].map(el=>el.dataset.messageId),
        modelRejected:[...document.querySelectorAll(card)].some(el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]')),
        preparationFailed:findPreparationFailures().length>0,
        existingResend:findResend(null),
      }),modelRejection,firstSendPreparationFailures,unsubmittedResendButton);
      if(!resend)await preparePrompt(client,activeRoute,prompt,signal,turn,attachments);
      else state.users.push(resend.messageID);
      return state;
    });
    const netStart=network.length;
    const previousSession=priorSession;
    let acceptance;
    const activity=()=>submissionActivity(network,netStart,ws.id,turn.submitted_at,previousSession);
    const sampleSubmission=()=>{
      const current=activity();
      if(turn.desktop_rejection?.stage==="before-session-create" && current.firstSendWriteObserved){
        turn.desktop_submit_state="attempted";
        turn.desktop_rejection.contradictory_http_observed_at??=Date.now();
      }
      if(turn.desktop_rejection?.code==="DESKTOP_RESEND_NOT_DISPATCHED" &&
        (current.prompts.length || resend?.activity().prompts.length)){
        // Never release the transition guard on contradictory late HTTP evidence.
        turn.desktop_submit_state="attempted";
        turn.desktop_rejection.contradictory_http_observed_at??=Date.now();
        turn.submission_correlation="ambiguous-http";
      }
      const candidates=submittedRequests(current);
      updateSessionCreation(turn,current.creation);
      markSubmissionCheckpoint(turn,candidates);
      reconcileSubmission(turn,candidates);
      syncRecoveryActions(turn,ws.id,network);
      if(resend && resend.activity().prompts.some(request=>request.messageID===resend.messageID || request.started_at<turn.submitted_at)){
        turn.submission_correlation="ambiguous-http";
      }
      if(acceptance)updateHttpAcceptance(acceptance,turn);
      if(turn.sessionId)turn.network=network.slice(netStart).filter(request=>request.method!=="OPTIONS" && request.sessionId===turn.sessionId);
    };
    if(context.desktopModel){
      const model=await readInRoute(client,signal,activeRoute,modelMenu,'status',context.desktopModel);
      if(!model?.selected||model.open){
        turn.desktop_submit_state="not-submitted";
        throw Object.assign(Error("发送前模型已变化，未发题"),{blocked:true,code:"DESKTOP_MODEL_CHANGED"});
      }
    }
    turn.submitted_at=Date.now();
    turn.desktop_submit_state="attempted";
    registerSubmissionObserver?.(sampleSubmission);
    await save();
    try{
      await measureDesktopStage(row,"submit-action",async()=>{
        if(signal.aborted){
          turn.desktop_submit_state="not-submitted";
          signal.throwIfAborted();
        }
        if(resend && resend.activity().prompts.length){
          turn.submission_correlation="ambiguous-http";
          throw Object.assign(Error("原轮已出现提交请求，停止重发"),{code:"DESKTOP_RESEND_CONFLICT"});
        }
        turn.transcript_key=[ws.id,turn.index,turn.submitted_at].join(':');
        const action=resend
          ? pageExpression(unsubmittedResendButton,[resend.messageID,true])
          : pageExpression(draftTextOrSubmit,[input,prompt.replace(/\r\n/g,"\n"),true,...draftArgs(attachments)]);
        const watch=pageExpression(watchTranscript,[turn.transcript_key,draftRoute,before.users]);
        const verify=context.desktopModel ? pageExpression(modelMenu,['status',context.desktopModel]) : '({selected:true})';
        const submit=()=>evaluate(client,'(()=>{if(location.hash.split("?")[0]!=='+JSON.stringify(activeRoute)+
          ')throw Error("当前窗口已离开本题会话");const selection='+verify+
          ';if(!selection?.selected||selection.open)return null;try{'+watch+'}catch{}return '+action+';})()',{signal,timeoutMs:5000});
        const draft=await (context.interact ? context.interact(submit) : submit());
        if(draft===null){
          turn.desktop_submit_state="not-submitted";
          throw Object.assign(Error(resend?"本题的重发按钮已失效":"发送时本题输入框已消失"),{code:"DESKTOP_SUBMIT_NOT_DISPATCHED"});
        }
      });
      turn.desktop_submit_action_returned_at=Date.now();
    }catch(error){
      sampleSubmission();
      signal.throwIfAborted();
      if(error.code!=="CDP_TIMEOUT")throw error;
      // The mutation may have run before CDP timed out. Observe this attempt without sending again.
      turn.desktop_submit_action_error=errorDetail(error);
      await save();
    }
    if(turn.desktop_submit_action_returned_at)await onCheckpoint?.("send-clicked",{workspaceId:ws.id,index:turn.index});
    acceptance={name:"http-acceptance",status:"unverified",elapsed_ms:null};
    row.desktop_stages.push(acceptance);
    let retryFailure;
    const checkResend=async()=>{
      if(!previousSession || !Number.isFinite(turn.desktop_submit_action_returned_at) ||
        turn.submission_correlation==="ambiguous-http" || turn.operationId || activity().prompts.length)return;
      const messageID=await readSubmittedTurnDom(client,signal,turn,(route,id,findResend)=>
        location.hash.split("?")[0]===route ? findResend(id) : null,activeRoute,turn.messageID??null,unsubmittedResendButton);
      if(typeof messageID!=="string" || messageID===before.existingResend || before.users.includes(messageID)){
        retryFailure=undefined;
        return;
      }
      // A retry must have its own failure card. Never click it again. Allow time
      // for late HTTP events and verify the previous committed turn twice.
      if(resend && (messageID===resend.messageID || resend.activity().prompts.length ||
          turn.desktop_resend.prompt_verified_at || turn.engine_user_message_observed_at))return;
      if(resend && retryFailure?.id===messageID && Date.now()-retryFailure.at<2000)return;
      let messages;
      try{
        messages=await readEngine("/session/"+encodeURIComponent(previousSession)+"/message",signal);
      }catch(error){
        signal.throwIfAborted();
        if(isEngineObservationTimeout(error))return;
        throw error;
      }
      if(!Array.isArray(messages) || messages.some(message=>message.info?.id===messageID) || activity().prompts.length)return;
      if(resend){
        const previous=row.turns[i-1];
        const lastUser=messages.findLast(m=>m.info?.role==="user")?.info;
        if(!previous?.messageID || previous.status!=="completed" || lastUser?.sessionID!==previousSession ||
            lastUser.id!==previous.messageID || messages.some(m=>m.info?.id===resend.messageID) ||
            turn.operationId || resend.activity().prompts.length || turn.submission_correlation==="ambiguous-http"){
          retryFailure=undefined;
          return;
        }
        if(retryFailure?.id!==messageID){
          retryFailure={id:messageID,at:Date.now()};
          return;
        }
        const confirmed=await readSubmittedTurnDom(client,signal,turn,(route,id,findResend)=>
          location.hash.split("?")[0]===route ? findResend(id) : null,activeRoute,messageID,unsubmittedResendButton);
        if(confirmed!==messageID || activity().prompts.length || resend.activity().prompts.length ||
            turn.operationId || turn.submission_correlation==="ambiguous-http"){
          retryFailure=undefined;
          return;
        }
        turn.sessionId=previousSession;
        turn.messageID=messageID;
        turn.desktop_submit_state="not-submitted";
        turn.desktop_rejection={code:"DESKTOP_RESEND_NOT_DISPATCHED",stage:"before-http",
          first_observed_at:retryFailure.at,observed_at:Date.now(),last_persisted_user_id:lastUser.id};
        Object.assign(acceptance,{status:"failed",elapsed_ms:Date.now()-turn.submitted_at});
        await save();
        throw Object.assign(Error("续问重发后仍未派发，已核对原会话、未提交卡片和两次发送记录，停止重发"),
          {code:turn.desktop_rejection.code});
      }
      throw Object.assign(Error("本轮在派发前结束，重新发送原草稿"),{
        code:"DESKTOP_RESEND_CONFIRMED",resend:{messageID,activity,submittedAt:turn.submitted_at},
      });
    };
    const sid=await measureDesktopStage(row,"desktop-user-message",async()=>{
      try{
        return await observeSubmittedUser(context,turn,activity,before,prompt,draftRoute,previousSession,checkResend,sampleSubmission);
      }finally{
        sampleSubmission();
      }
    });
    assertPromptDispatch(turn);
    assert(turn.submission_correlation!=="ambiguous-http","本轮请求回执与桌面用户消息无法唯一关联");
    priorSession=sid;await save();
    if(turn.desktop_submit_action_error)await onCheckpoint?.("send-clicked",{workspaceId:ws.id,index:turn.index});
    await onCheckpoint?.("user-message-observed",{workspaceId:ws.id,index:turn.index,sessionId:sid,messageId:turn.messageID});
    const switchResult=job.scenario_id==="workspace-switch-mid-turn" ? await switchWhileRunning(context,turn,draftRoute) : null;
    let terminal=null, visibleRunningId=null, checkpointAssistantId=null, inventoriedAssistantId=null;
    let readbackLimit, readbackSignal, consecutiveTimeouts=0;
    let stalledApprovalSince=null, stalledApprovalId=null, lastApprovalProbeAt=0;
    const stalledApprovalBudgetMs=Number.isFinite(job.stalled_approval_ms) && job.stalled_approval_ms > 0
      ? job.stalled_approval_ms
      : (job.permission_mode === "full" ? 30_000 : 45_000);
    const checkStalledApproval=async pending=>{
      if(approval || terminal)return;
      if(!pending){stalledApprovalSince=null;stalledApprovalId=null;return;}
      const kind=pending.kind==="sandbox" ? "sandbox" : "permission";
      const key=kind+":"+(pending.sessionId??sid)+":"+(pending.requestId??"");
      const now=Date.now();
      if(!stalledApprovalSince || stalledApprovalId!==key){
        stalledApprovalSince=now;stalledApprovalId=key;
      }
      const elapsed=now-stalledApprovalSince;
      if(context.approvalAssist && job.permission_mode==="full" && kind==="permission" && pending.requestId){
        const attempts=permissionAttempts(network,ws.id,turn,pending.requestId);
        const assist=await maybeAssistStalledApproval(context,sid,turn,{...pending,elapsedMs:elapsed},attempts);
        if(assist?.assisted){
          stalledApprovalSince=Date.now();
          await save();
          return;
        }
      }
      if(elapsed>=stalledApprovalBudgetMs){
        const reqId=pending.requestId??null;
        turn.stalled_approval={kind,requestId:reqId,sessionId:pending.sessionId??sid,permission_mode:job.permission_mode??null,
          detected_at:stalledApprovalSince,elapsed_ms:elapsed};
        const attempts=kind==="sandbox"
          ? sandboxAttempts(network,ws.id,turn,reqId,pending.sessionId??sid)
          : permissionAttempts(network,ws.id,turn,reqId);
        turn.stalled_approval.replies=attempts;
        await save();
        const cardName=kind==="sandbox" ? "沙箱审批卡片" : "审批卡片";
        const label=attempts.length && attempts.every(a=>a.canceled && !a.httpStatus)
          ? (kind==="sandbox" ? "沙箱审批回执请求被取消，原审批仍挂起" : "审批回执请求被取消，原审批仍挂起")
          : job.permission_mode==="full"
          ? "完全访问模式下"+cardName+"持续挂起未自动放行"
          : "非审批用例出现"+cardName+"持续挂起未处理";
        throw Object.assign(Error(label+"（等待 "+Math.round(elapsed/1000)+"s"+
          (reqId?"，"+reqId:"")+"）"),
          {code:kind==="sandbox" ? "SANDBOX_APPROVAL_STALLED" : "PERMISSION_AUTO_RESOLVE_STALLED"});
      }
    };
    const readbackExpired=()=>Boolean(readbackLimit && (readbackLimit.aborted ||
      Date.now()-turn.desktop_reply_readback.started_at>=desktopReplyReadbackMs));
    const checkReadbackDeadline=async()=>{
      signal.throwIfAborted();
      if(readbackExpired())throw desktopReplyReadbackTimeout();
      const readback=turn.desktop_reply_readback;
      if(readback?.uses_case_deadline && !readback.deferred_at && Date.now()-readback.started_at>=desktopReplyReadbackMs){
        readback.deferred_at=Date.now();
        await save();
      }
    };
    let pollDelay=300,lastFailureProbeAt=0,lastEmptyProbeAt=0,syntheticGuard=null;
    const questions=questionDeadline(turn,signal,context.questionTimeoutSeconds);
    let away;
    const routeError=()=>Object.assign(Error("已离开原测试会话，停止读取本轮桌面正文"),
      {blocked:true,code:"DESKTOP_REPLY_ROUTE_CHANGED"});
    const observeAway=async()=>{
      sampleSubmission();
      if(!canObserveAway(turn,ws.id,activity().prompts))throw routeError();
      const scope=readbackSignal??questions.signal;
      const observed=await readEngineForPoll(readEngine,"/session/"+encodeURIComponent(sid)+"/message",scope,turn,save);
      if(!observed)return;
      const messages=observed.data;
      const user=exactDesktopUser(messages,turn);
      if(!user || messages.findLast(m=>m.info?.role==="user" && m.info.sessionID===sid)!==user)throw routeError();
      // Do not resend, navigate, approve or answer a question on a different page.
      await observeQuestions({...context,questionMode:"manual"},turn,messages,scope,questions);
      const done=exactDesktopTerminal(messages,turn);
      if(done)away.terminal_at??=Date.now();
      else delete away.terminal_at;
      const visible=await readSubmittedTurnDom(client,scope,turn,originalTurnVisible,
        draftRoute+"/"+encodeURIComponent(sid),ws.id,activeTranscript,turn.messageID);
      if(visible){
        away.restored_at=Date.now();
        away=undefined;
        // Re-read both the latest assistant and the UI before confirming anything.
        if(terminal && !done){
          delete turn.desktop_reply_readback;
          readbackLimit=readbackSignal=undefined;
        }
        terminal=null;
        visibleRunningId=null;
        pollDelay=300;
        await save();
      }else if(done && Date.now()-away.terminal_at>=15000){
        // The existing settlement path keeps engine-only evidence separate from UI completion.
        throw routeError();
      }
    };
    const readReply=async(scope=questions.signal)=>{
      sampleSubmission();
      assertPromptDispatch(turn);
      if(!terminal && !turn.submit_request_id && !turn.operationId)await checkResend();
      turn.engine_reply_reads=(turn.engine_reply_reads??0)+1;
      const before=turn.last_snapshot_sha256;
      const observed=await readEngineForPoll(readEngine,"/session/"+encodeURIComponent(sid)+"/message",scope,turn,save);
      pollDelay=nextObservationDelay(pollDelay,before!==turn.last_snapshot_sha256);
      if(!observed)return;
      const {data:messages}=observed;
      if(resend && !turn.desktop_resend.prompt_verified_at){
        const user=messages.find(({info})=>info?.role==="user" && info.sessionID===sid && info.id===turn.messageID);
        if(!user)return;
        const normalize=text=>text.replace(/\r\n/g,"\n").trim();
        const text=(user.parts??[]).filter(part=>part.type==="text" && !part.synthetic && !part.ignored)
          .map(part=>part.text).join("\n");
        if(normalize(text)!==normalize(prompt)){
          throw Object.assign(Error("重发请求对应的用户正文与原题不一致"),{code:"DESKTOP_RESEND_PROMPT_MISMATCH"});
        }
        turn.desktop_resend.prompt_verified_at=Date.now();
      }
      const reply=boundReply(messages,turn);
      syntheticGuard=syntheticGuardEvidence(messages,turn,reply);
      if(reply)delete turn.failure_candidate;
      const observe=()=>observeQuestions(context,turn,messages,scope,questions);
      if(context.interact && messages.some(m=>m.parts?.some(p=>p.tool==='question' && p.state?.status==='running'))){
        await context.interact(observe);
      }else await observe();
      if(!reply && context.readFailure && turn.engine_user_message_observed_at && Date.now()-lastFailureProbeAt>=2000){
        lastFailureProbeAt=Date.now();
        sampleSubmission();
        const surface=await readSubmittedTurnDom(client,scope,turn,failureSurface,draftRoute+"/"+encodeURIComponent(sid),turn.messageID);
        await checkStalledApproval(surface?.pending);
        if(await observeFailedAttempt({turn,workspaceId:ws.id,requests:network,surface,readFailure:context.readFailure,
            save,signal:scope}))throw productFailureError(turn);
      }
      if(reply?.info.error){
        if(turn.retry_recovery || isRetryableEngineError(reply.info.error)){
          sampleSubmission();
          // A second renderer POST is a competing submission, not an internal retry.
          if(turn.submission_correlation==="ambiguous-http" || activity().prompts.some(request=>
              request.messageID && request.messageID!==submittedMessageId(turn))){
            turn.submission_correlation="ambiguous-http";
            throw Object.assign(Error("恢复期间出现其他提交，不能归入原轮"),{code:"SUBMISSION_AMBIGUOUS"});
          }
          const windowMs=Number.isFinite(job.retry_recovery_window_ms) && job.retry_recovery_window_ms>=0
            ? job.retry_recovery_window_ms : 15_000;
          const previous=turn.retry_recovery?.status;
          const state=advanceRetryRecovery(turn,messages,reply,windowMs);
          if(previous!==turn.retry_recovery.status)await save();
          if(state==="tracking"){visibleRunningId=null;pollDelay=300;}
          if(state!=="failed")return null;
        }
        throw Error("引擎返回错误 "+JSON.stringify(reply.info.error).slice(0,800));
      }
      if(approval && !terminalReply(reply) && !row.scenario_evidence.approval){
        const approve=()=>maybeApprove(context,sid,turn,messages);
        await (context.interact ? context.interact(approve) : approve());
      }
      return reply;
    };
    const final=await measureDesktopStage(row,"engine-and-desktop-reply",()=>until(questions.signal,async()=>{
      if(away){await observeAway();return;}
      const last=terminal??await readReply();
      if(!last)return;
      if(terminalReply(last)){
        terminal=last;
        // Artifact evidence belongs to the exact engine terminal even if the renderer cannot read back its final card.
        if(job.case_id==='OPS-C09' && inventoriedAssistantId!==last.info.id){
          inventoriedAssistantId=last.info.id;
          await recordResultVerification(row,'引擎结束时的产物快照',async()=>{
            turn.outputs=await inventory(job.output_dir,job.expected.files);
            turn.engine_output_assistant_id=last.info.id;
          });
          await save();
        }
        if(afterEngineTerminal && checkpointAssistantId!==last.info.id){
          await afterEngineTerminal(turn);
          checkpointAssistantId=last.info.id;
        }
        if(!readbackSignal || readbackLimit){
          sampleSubmission();
          const receipt=findReadablePrompt(activity().prompts,ws.id,turn);
          const usesCaseDeadline=last.info.sessionID===sid && turn.submission_correlation!=="ambiguous-http" &&
            Boolean(receipt && receipt.request_id===turn.submit_request_id);
          if(!readbackSignal){
            readbackLimit=usesCaseDeadline ? undefined : AbortSignal.timeout(desktopReplyReadbackMs);
            readbackSignal=readbackLimit ? AbortSignal.any([signal,readbackLimit]) : signal;
            turn.desktop_reply_readback={status:"waiting",assistant_id:last.info.id,started_at:Date.now(),
              ...(usesCaseDeadline ? {uses_case_deadline:true,checkpoint_ms:desktopReplyReadbackMs} : {budget_ms:desktopReplyReadbackMs})};
            await save();
          } else if(usesCaseDeadline){
            readbackLimit=undefined;
            readbackSignal=signal;
            delete turn.desktop_reply_readback.budget_ms;
            Object.assign(turn.desktop_reply_readback,{uses_case_deadline:true,checkpoint_ms:desktopReplyReadbackMs});
            await save();
          }
        }
        turn.desktop_reply_readback.assistant_id=last.info.id;
        await checkReadbackDeadline();
      }
      if(!terminal && last.info.id===visibleRunningId){
        if(!approval && Date.now()-lastApprovalProbeAt>=3000){
          lastApprovalProbeAt=Date.now();
          const surface=await readSubmittedTurnDom(client,questions.signal,turn,failureSurface,draftRoute+"/"+encodeURIComponent(sid),turn.messageID);
          await checkStalledApproval(surface?.pending);
        }
        return;
      }
      const beforeTimeouts=turn.cdp_read_timeouts;
      const visual=await readTurnProbe(terminal?'terminal-reply':null,client,readbackSignal??questions.signal,turn,(id,route,panel,userId,watchApproval,readSurface,readStamp,key)=>{
        if(location.hash.split("?")[0]!==route)return {differentRoute:true};
        const users=[...document.querySelectorAll(panel+' [data-message-role="user"][data-message-id]')]
          .filter(n=>n.getClientRects().length && !n.closest('[aria-hidden="true"]'));
        if(users.at(-1)?.dataset.messageId!==userId)return null;
        const selector=panel+' [data-message-role="assistant"][data-message-id="'+CSS.escape(id)+'"] .markdown-content.prose';
        const prose=[...document.querySelectorAll(selector)].filter(n=>n.getClientRects().length && !n.closest('[aria-hidden="true"]')).map(n=>n.innerText).join("\n");
        const pendingApproval=watchApproval ? readSurface(route,userId)?.pending : null;
        const stamp=readStamp(key,route,userId,id);
        return {text:prose,stamp,stopped:![...document.querySelectorAll('button[aria-label="停止"]')].some(b=>b.getClientRects().length),pendingApproval};
      },last.info.id,draftRoute+"/"+encodeURIComponent(sid),activeTranscript,turn.messageID,!approval,failureSurface,readTranscriptStamp,turn.transcript_key??null);
      if(visual?.text){
        retainTranscriptStamp(turn,visual.stamp,draftRoute+"/"+encodeURIComponent(sid),last.info.id);
        if(terminal)turn.final_text_observed_at=Date.now();
      }
      if(visual?.differentRoute){
        sampleSubmission();
        if(job.scenario_id || job.special_driver || !canObserveAway(turn,ws.id,activity().prompts))throw routeError();
        away={started_at:Date.now()};
        (turn.route_interruptions??=[]).push(away);
        await save();
        return;
      }
      if(!terminal){lastApprovalProbeAt=Date.now();await checkStalledApproval(visual?.pendingApproval??null);}
      if(terminal)await checkReadbackDeadline();
      if(!terminal && visual?.text)visibleRunningId=last.info.id;
      if(visual?.text&&!turn.first_visible_observed_at){turn.first_visible_observed_at=Date.now();turn.visible_text=visual.text;await save();}
      if(terminal && beforeTimeouts!==turn.cdp_read_timeouts){
        consecutiveTimeouts++;
        const pause=Math.min(2000,300*consecutiveTimeouts)-300;
        if(pause)await sleep(pause,undefined,{signal:readbackSignal});
      }else consecutiveTimeouts=0;
      if(terminal && visual?.stopped && !visual.text && !replyText(last).trim() &&
          last.info.finish==="stop" && Date.now()-lastEmptyProbeAt>=2000){
        lastEmptyProbeAt=Date.now();
        const fresh=await readReply(readbackSignal);
        if(!fresh)return;
        if(!terminalReply(fresh)||fresh.info.id!==last.info.id||replyText(fresh).trim()){
          terminal=null;
          delete turn.desktop_reply_readback;
          readbackLimit=readbackSignal=undefined;
          return;
        }
        if(syntheticGuard && turn.submission_correlation!=="ambiguous-http"){
          const matched=await readSubmittedTurnDom(client,readbackSignal,turn,(panel,route,ids)=>{
            if(location.hash.split("?")[0]!==route)return false;
            const visible=selector=>[...document.querySelectorAll(panel+' '+selector)]
              .filter(n=>n.getClientRects().length&&!n.closest('[aria-hidden="true"]')).at(-1);
            const answer=visible('[data-message-role="assistant"][data-message-id]');
            return visible('[data-message-role="user"][data-message-id]')?.dataset.messageId===ids.originalUser &&
              answer?.dataset.messageId===ids.syntheticAssistant && answer.innerText.includes("MB01");
          },activeTranscript,draftRoute+"/"+encodeURIComponent(sid),syntheticGuard);
          if(matched===true){
            turn.synthetic_guard={...syntheticGuard,observed_at:Date.now()};
            throw Object.assign(Error("原轮无正文，系统补问的回复显示 MobileWorkGuard 拦截（MB01），未将补问计为原轮读回"),
              {code:"DESKTOP_SYNTHETIC_GUARD_RESPONSE",blocked:true});
          }
        }
      }
      if(!terminal||!visual?.stopped||!visual.text)return;
      // Revalidate once the desktop catches up. A replacement assistant or changed body
      // must get a fresh DOM observation before it can complete the turn.
      const confirmed=await readReply(readbackSignal);
      await checkReadbackDeadline();
      if(confirmed===undefined)return;
      terminal=terminalReply(confirmed)?confirmed:null;
      if(!terminal){
        // An authoritative read superseded the earlier terminal. Resume engine observation.
        delete turn.desktop_reply_readback;
        readbackLimit=readbackSignal=undefined;
        consecutiveTimeouts=0;
        await save();
      }
      if(!terminal || confirmed.info.id!==last.info.id || confirmed.info.finish!==last.info.finish ||
        confirmed.info.time.completed!==last.info.time.completed || replyText(confirmed)!==replyText(last))return;
      return {last:confirmed,visual};
    },"未取得本轮引擎终态与界面正文",(job.timeout_s+Math.max(job.approval_grace_s??0,context.questionTimeoutSeconds??60))*1000,()=>away?1000:terminal?300:pollDelay).catch(async error=>{
      if(questions.signal.reason?.code==="QUESTION_INPUT_TIMEOUT")throw questions.signal.reason;
      const readback=turn.desktop_reply_readback;
      if(!readback)throw error;
      if(error.code==="DESKTOP_SYNTHETIC_GUARD_RESPONSE"){
        Object.assign(readback,{status:"blocked",reason:"synthetic-guard-response",ended_at:Date.now()});
        await save();
        throw error;
      }
      const timeout=!signal.aborted && readbackExpired();
      const caseTimedOut=signal.aborted && signal.reason?.name==="TimeoutError";
      if(timeout && error.code!=="DESKTOP_REPLY_READBACK_TIMEOUT")error=desktopReplyReadbackTimeout(error);
      const status=timeout || caseTimedOut || error.name==="TimeoutError" ? "timeout" : signal.aborted ? "cancelled" : "unavailable";
      const reason=timeout ? "readback-budget" : signal.aborted
        ? (status==="timeout" ? "case-deadline" : "case-cancelled")
        : error.code==="CDP_CONNECTION_LOST" ? "cdp-disconnected" : "readback-error";
      Object.assign(readback,{status,reason,ended_at:Date.now()});
      await save();
      throw error;
    })).finally(()=>{questions.dispose();sampleSubmission();});
    assertPromptDispatch(turn);
    assert(turn.submission_correlation!=="ambiguous-http","本轮请求回执与桌面用户消息无法唯一关联");
    turn.text=replyText(final.last);
    Object.assign(turn.desktop_reply_readback,{status:"confirmed",ended_at:Date.now()});
    turn.visible_text=final.visual.text;turn.assistant_message_id=final.last.info.id;
    // Do not block settlement on observer teardown. The key protects the next turn.
    void evaluate(client,'(()=>{const w=globalThis[Symbol.for("mw.eval.transcript")];if(w?.key==='+JSON.stringify(turn.transcript_key)+')w.stop()})()',
      {signal,timeoutMs:1500}).catch(()=>{});
    turn.ended_at=Date.now();turn.status="completed";turn.desktop_submit_state="settled";
    await save();
    if(switchResult?.listEvidence)await recordResultVerification(row,'工作区往返列表回执',()=>switchResult.listEvidence);
    await recordResultVerification(row,'产物快照',async()=>{turn.outputs=await inventory(job.output_dir);});
    if(job.generic_driver)await recordResultVerification(row,'本轮交付回执快照',async()=>{
      turn.deliveries=await snapshotDeliveries(job,turn);
    });
    if(approval){
      const verificationSignal=AbortSignal.any([signal,AbortSignal.timeout(5000)]);
      await recordResultVerification(row,'审批响应与原子调用核验',()=>verifyApproval({
        ...context,readEngine:route=>readEngine(route,verificationSignal),
      }));
    }
    await save();
    if(i===0)await context.endFirstSend?.();
    await afterTurn?.(turn,i);
  };
  for(const i of prompts.keys()){
    try{
      await executeTurn(i);
    }catch(error){
      if(error.code!=="DESKTOP_RESEND_CONFIRMED")throw error;
      signal.throwIfAborted();
      const turn=row.turns[i];
      turn.desktop_submit_state="not-submitted";
      turn.desktop_rejection={code:error.code,stage:"before-http",observed_at:Date.now()};
      await save();
      await executeTurn(i,error.resend);
    }
  }
}

// Only use this for DOM reads after submission: retrying a click could send twice.
export async function readSubmittedTurnDom(client,signal,turn,read,...args){
  signal.throwIfAborted();
  return readTurnProbe(null,client,signal,turn,read,...args);
}

async function readTurnProbe(kind,client,signal,turn,read,...args){
  signal.throwIfAborted();
  const run=async timeoutMs=>{
    const probe=pageExpression(read,args);
    if(!kind)return evaluate(client,probe,{timeoutMs,signal});
    const start=Date.now();
    const envelope=await evaluate(client,'(()=>{const entered=Date.now();const value='+probe+
      ';return {entered,exited:Date.now(),value};})()',{timeoutMs,signal});
    if(!Number.isFinite(envelope?.entered)||!Number.isFinite(envelope.exited))return envelope;
    const samples=turn.dom_read_probes??=[];
    if(samples.length<100||Date.now()-start>=5000)samples.push({kind,started_at:start,
      entry_delay_ms:envelope.entered-start,execution_ms:envelope.exited-envelope.entered,
      return_ms:Date.now()-envelope.exited,matched:kind==='accepted-user'?envelope.value?.state==='matched':!!envelope.value?.text});
    return envelope.value;
  };
  const readOnce=()=>kind?retainedRead(turn,kind,run):run(5000);
  try{
    try{return await readOnce();}
    catch(error){
      signal.throwIfAborted();
      if(error.code!=="CDP_CONNECTION_LOST" || !await client.recoverReadOnly?.(error,signal,{afterSubmit:true}))throw error;
      signal.throwIfAborted();
      return await readOnce();
    }
  }catch(error){
    signal.throwIfAborted();
    if(error.code!=="CDP_TIMEOUT"||error.method!=="Runtime.evaluate")throw error;
    turn.cdp_read_timeouts=(turn.cdp_read_timeouts??0)+1;
    turn.last_cdp_read_timeout_at=Date.now();
    return null;
  }
}
