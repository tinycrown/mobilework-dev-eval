import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { evaluate, evaluateReadOnly } from "./lib-cdp.mjs";
import { isEngineObservationTimeout, measureDesktopStage, readEngineForPoll,
  recordDesktopPromptRequest as recordSubmission, recordResultVerification, submissionObservationMs } from "./dev-observation.mjs";
import { maybeApprove, verifyApproval } from "./unified-approval.mjs";
import { switchWhileRunning } from "./unified-workspace-active.mjs";
import { errorDetail } from "./storage.mjs";
import { findPromptReceipt, samePromptOperation } from "./submission-receipt.mjs";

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
async function until(signal,fn,label,budget=30000){
  const end=Date.now()+budget;
  do{signal.throwIfAborted();const value=await fn();if(value)return value;await sleep(300,undefined,{signal});}while(Date.now()<end);
  throw Object.assign(Error(label+"，等待超时"),{name:"TimeoutError"});
}
export function draftAttachments(sel,record,operation){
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
      return remove?.matches('button[type="button"]') && currentRemoveLabels.includes(remove.getAttribute('aria-label'))
        ? [{name,remove}] : [];
    }
    const remove=element.parentElement?.parentElement?.querySelector(":scope > button[title]");
    return visible(remove) ? [{name,remove}] : [];
  });
  const names=chips.map(chip=>chip.name).sort();
  if(!operation)return names;
  if(location.hash.split("?")[0]!==record.route || localStorage.getItem("openwork.react.newTaskDraftWorkspace")!==record.workspaceId)
    return {status:"preserved",reason:"draft-target-changed"};
  if(!root?.matches('[data-home-guide="composer"]') || document.querySelectorAll(sel).length!==1 ||
    JSON.stringify(names)!==JSON.stringify(record.names))
    return {status:"preserved",reason:"attachments-changed"};
  const editor=root.querySelector('[contenteditable="true"][data-lexical-editor="true"]');
  if(!visible(editor) || editor.innerText.trim() || editor.querySelector('[contenteditable=false]') ||
    [...document.querySelectorAll('[role="dialog"][aria-modal="true"],button[aria-label="停止"]')].some(visible))
    return {status:"preserved",reason:"draft-not-empty-or-active"};
  const key=Symbol.for("mobilework.eval.draft-attachment-claim");
  if(operation==="claim"){
    window[key]={token:record.token,buttons:new WeakSet(chips.map(chip=>chip.remove))};
    return {status:"claimed"};
  }
  const claim=window[key];
  if(claim?.token!==record.token || !chips.every(chip=>claim.buttons.has(chip.remove) && !chip.remove.disabled))
    return {status:"preserved",reason:"attachment-ownership-unconfirmed"};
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
    return !editor?.innerText.trim() && !editor?.querySelector('[contenteditable=false]') &&
      !attachments.length && ![...document.querySelectorAll('button[aria-label="停止"]')].some(visible);
  };
  const safeDraftExpression="("+safeDraft.toString()+")("+JSON.stringify(input)+","+pageExpression(draftAttachments,[fileInput])+")";
  const safeInCurrentRoute="location.hash.split('?')[0]==="+JSON.stringify(before)+"&&"+safeDraftExpression;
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
    await client.send("Page.reload");
    await until(signal,()=>readPage(client,signal,()=>!!document.querySelector('[data-testid="workspace-section-header"]')),"等待工作区列表重新加载");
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
  await until(signal,()=>readInRoute(client,signal,before,workspaceAction,workspaceId,false),"未找到本题工作区行的新建任务入口");
  // Evaluate the last safety check in the same command as the UI action.
  const action=`(()=>{if(location.hash.split("?")[0]!==${JSON.stringify(before)})return false;
    return ${safeDraftExpression}&&${pageExpression(workspaceAction,[workspaceId,true])};})()`;
  const navigation={networkIndex:network.length,startedAt:Date.now()};
  assert(await evaluate(client,action,{signal}),"桌面状态已变化，未打开本题草稿");
  await until(signal,()=>readPage(client,signal,(id,h,s)=>{
    const editor=document.querySelector(s);
    return location.hash.split("?")[0]===h && localStorage.getItem("openwork.react.newTaskDraftWorkspace")===id &&
      !!editor && !editor.innerText.trim();
  },workspaceId,route,input),"新任务草稿尚未绑定本题工作区");
  return navigation;
}

export function rendererWorkspaceState(workspaceId, workspacePath, origin, route, ignoreCase){
  const sameRoute=location.hash.split('?')[0]===route;
  const state=window.__openwork?.slice?.('route');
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
    bound:state.selectedWorkspaceId===workspaceId && !state.selectedSessionId,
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
            const event=scoped ? new CustomEvent('mobilework:workspace-sessions-changed',{detail:{workspaceId:id}})
              : new Event('openwork-server-settings-changed');
            window.dispatchEvent(event);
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
  if(claim?.status==="claimed")evidence.draft_attachments=record;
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

export async function setDraftPermission(client,mode,signal,route){
  const label=mode==="full"?"完全访问权限":"默认权限";
  const full=mode==="full";
  const read=()=>readInRoute(client,signal,route,draftPermissionControl,label,"read",full);
  if(await read())return;
  const opened=await inRoute(client,route,draftPermissionControl,label,"open",full);
  assert(opened,"新任务的权限选择器尚未就绪或其他弹窗已打开");
  if(opened==="already-selected")return;
  await until(signal,()=>inRoute(client,route,draftPermissionControl,label,"select",full),"未发现本题权限选项");
  if(full)await until(signal,()=>inRoute(client,route,draftPermissionControl,label,"confirm",full),"未找到本题完全访问权限确认框");
  await until(signal,read,"未确认新任务权限");
}

export async function inventory(dir,expectedNames){
  const items=[];
  const expected=expectedNames?new Set(expectedNames.map(name=>name.replaceAll("\\","/").toLowerCase())):null;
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

function draftTextOrSubmit(selector,expected,submit,clearWorkspace,phase){
  const editor=document.querySelector(selector);
  if(!editor)return clearWorkspace?{status:"preserved",reason:"editor-missing"}:null;
  let value=editor.innerText.replace(/\r\n/g,"\n");
  const last=editor.lastElementChild?.lastChild;
  // Lexical 0.35 renders one extra BR at the caret after a terminal LineBreakNode.
  // Only remove that DOM placeholder, preserving the actual trailing line break(s).
  if(last?.nodeName==="BR" && last.previousSibling?.nodeName==="BR" &&
      last.parentElement.tagName==="P" && editor.querySelector("[data-lexical-text]") && value.endsWith("\n\n"))
    value=value.slice(0,-1);
  if(clearWorkspace){
    const route="#/workspace/"+encodeURIComponent(clearWorkspace)+"/session";
    if(location.hash.split("?")[0]!==route || localStorage.getItem("openwork.react.newTaskDraftWorkspace")!==clearWorkspace)
      return {status:"preserved",reason:"draft-target-changed"};
    if(document.querySelectorAll(selector).length!==1 || document.activeElement!==editor ||
        editor.querySelector('[contenteditable=false]') || document.querySelector('[role=dialog],button[aria-label="停止"]'))
      return {status:"preserved",reason:"editor-not-exclusively-active"};
    if(!expected || value!==expected)return {status:"preserved",reason:"text-changed"};
    const selection=document.getSelection(), range=document.createRange();
    if(!selection)return {status:"preserved",reason:"selection-unavailable"};
    range.selectNodeContents(editor);
    if(phase==="select"){
      // Ask Lexical to select the full editor model as well as its DOM range.
      editor.dispatchEvent(new KeyboardEvent("keydown",{key:"a",code:"KeyA",keyCode:65,which:65,
        ctrlKey:true,bubbles:true,cancelable:true}));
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

export async function clearFailedDraft(client,row,turn,ownedWorkspaces){
  const inputRecord=turn?.draft_input;
  const attachments=row.scenario_evidence?.draft_attachments;
  if(!ownedWorkspaces.has(row.workspaceId) || (!inputRecord && !attachments))return {status:"preserved",reason:"no-owned-input"};
  const rejected=turn?.desktop_rejection;
  const rejectedBeforeCreate=turn?.desktop_submit_state==="not-submitted" && rejected?.stage==="before-session-create" &&
    !rejected.contradictory_http_observed_at;
  if((turn?.submitted_at!=null && !rejectedBeforeCreate) || turn?.messageID || turn?.sessionId)
    return {status:"preserved",reason:"send-attempted-or-session"};
  const route="#/workspace/"+encodeURIComponent(row.workspaceId)+"/session";
  if(inputRecord && (inputRecord.route!==route || !inputRecord.started_empty || !inputRecord.input_completed_at))
    return {status:"preserved",reason:"input-ownership-unconfirmed"};
  if(rejectedBeforeCreate){
    const returned=await page(client,(expectedRoute,id,reason,findFailures)=>{
      if(location.hash.split("?")[0]!==expectedRoute || localStorage.getItem("openwork.react.newTaskDraftWorkspace")!==id)return false;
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
    await until(AbortSignal.timeout(2000),()=>inRoute(client,route,(findFailures,selector,needsEditor)=>{
      if(findFailures().length)return false;
      if(!needsEditor)return true;
      const editor=document.querySelector(selector);
      return !!editor && document.activeElement===editor;
    },firstSendPreparationFailures,input,Boolean(inputRecord)),"桌面尚未回到本题首发草稿");
  }
  const clearAttachments=async()=>{
    if(attachments.route!==route || attachments.workspaceId!==row.workspaceId)
      return {status:"preserved",reason:"attachment-ownership-unconfirmed"};
    const names=[...attachments.names],removed=[];
    while(names.length){
      const result=await page(client,draftAttachments,fileInput,{...attachments,names},"remove");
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
  const selected=await page(client,draftTextOrSubmit,input,expected,false,row.workspaceId,"select");
  if(selected.status!=="selected")return selected;
  const result=await page(client,draftTextOrSubmit,input,expected,false,row.workspaceId,"delete");
  if(result.status!=="attempted")return result;
  const verified=await page(client,(selector,h,id)=>{
    const editor=document.querySelector(selector);
    return location.hash.split("?")[0]===h && localStorage.getItem("openwork.react.newTaskDraftWorkspace")===id &&
      !!editor && !editor.textContent && !editor.innerText.replace(/\n/g,"");
  },input,route,row.workspaceId);
  if(verified && attachments){
    const removed=await clearAttachments();
    return {...result,status:removed.status==="cleared"?"cleared":"unverified",attachments:removed};
  }
  return {...result,status:verified?"cleared":"unverified"};
}

async function preparePrompt(client,route,prompt,signal,turn){
  const text=prompt.replace(/\r\n/g,"\n");
  await until(signal,()=>readInRoute(client,signal,route,s=>{
    const el=document.querySelector(s);return !!el && el.getAttribute("aria-readonly")!=="true";
  },input),"本题输入框未就绪");
  const state=await inRoute(client,route,s=>{
    const el=document.querySelector(s);
    if(!el||el.getAttribute("aria-readonly")==="true")return null;
    el.focus();
    return {value:el.innerText.replace(/\r\n/g,"\n"),focused:document.activeElement===el,
      empty:!el.textContent && !el.innerText.replace(/\n/g,"") && !el.querySelector('[contenteditable=false]')};
  },input);
  assert(state?.focused,"本题输入框未获得焦点");
  if(state.value!==text){
    assert(state.empty,"本题编辑器已有其他草稿，保留原文");
    assert(await readInRoute(client,signal,route,s=>document.activeElement===document.querySelector(s),input),"输入前已离开本题编辑器");
    signal.throwIfAborted();
    // One text input keeps the newlines in Lexical without Enter shortcuts or paste-chip conversion.
    await client.send("Input.insertText",{text},{signal});
    turn.draft_input={route,started_empty:true,input_completed_at:Date.now()};
  }
  const actual=await readInRoute(client,signal,route,draftTextOrSubmit,input,text,false);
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

function submittedRequests({prompts}){
  const identities=new Map(),conflicts=[];
  for(const request of prompts){
    const {sessionId,messageID}=request;
    if(!(request.http_status>=200 && request.http_status<300) ||
      typeof messageID!=="string" || !/^msg_[\w-]+$/.test(messageID))continue;
    const key=sessionId+"/"+messageID;
    const prior=identities.get(key);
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

function reconcileSubmission(turn,candidates){
  const submit=candidates[0];
  if(candidates.length>1 || turn.submission_correlation==="ambiguous-http" ||
    (submit && turn.messageID && (submit.sessionId!==turn.sessionId || submit.messageID!==turn.messageID))){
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
  if(turn.submission_http_status!==204)return;
  stage.status="completed";
  const responseAt=turn.submission_http_response_at;
  if(Number.isFinite(responseAt) && responseAt>=turn.submitted_at)
    stage.elapsed_ms=Math.round(responseAt-turn.submitted_at);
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

function replyText(reply){
  return (reply.parts??[]).filter(part=>part.type==="text"&&!part.synthetic&&!part.ignored).map(part=>part.text).join("");
}

async function observeSubmittedUser({client,signal,readEngine,save},turn,activity,before,prompt,draftRoute,priorSession,checkResend){
  const acceptanceDeadline=turn.submitted_at+submissionObservationMs;
  const stop=new AbortController();
  const observerSignal=AbortSignal.any([signal,stop.signal]);
  let lastObservedRoute=priorSession ? draftRoute+'/'+encodeURIComponent(priorSession) : draftRoute;
  let receiptObservedAt=null;
  const background=(async()=>{
    while(!observerSignal.aborted){
      const candidates=submittedRequests(activity());
      if(candidates.length>1){
        turn.submission_correlation="ambiguous-http";
        return;
      }
      const request=candidates[0];
      if(request){
        if(!turn.messageID){
          recordSubmission(turn,request);
          turn.submission_correlation="http";
          await save();
        }
        try{
          await readEngine("/session/"+encodeURIComponent(request.sessionId)+"/message",observerSignal);
          if(turn.engine_user_message_observed_at && turn.engine_terminal_observed_at)return;
        }catch(error){
          if(observerSignal.aborted)return;
          turn.pre_ui_engine_read_error=errorDetail(error);
          if(!isEngineObservationTimeout(error))return;
        }
      }
      await sleep(turn.desktop_confirmation_deferred_at?1000:300,undefined,{signal:observerSignal});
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
      const sessionId=accepted?.sessionId??priorSession;
      const expectedRoute=sessionId ? draftRoute+"/"+encodeURIComponent(sessionId) : null;
      const dom=await readSubmittedTurnDom(client,signal,turn,(prior,needle,routePrefix,expected,expectedId,ambiguous,panel,card,findPreparationFailures)=>{
        const route=location.hash.split("?")[0];
        if(expected ? route!==expected : !route.startsWith(routePrefix+"/") && route!==routePrefix)
          return {route,state:"other-route"};
        const rejected=expected && [...document.querySelectorAll(card)].some(el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]'));
        const nodes=[...document.querySelectorAll(panel+' [data-message-role="user"][data-message-id]')]
          .filter(el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]') && !prior.includes(el.dataset.messageId));
        const user=ambiguous ? null : expectedId ? nodes.find(el=>el.dataset.messageId===expectedId)
          : nodes.length===1 && nodes[0].innerText.replace(/\s+/g," ").includes(needle) ? nodes[0] : null;
        const draftMatches=route===routePrefix &&
          localStorage.getItem("openwork.react.newTaskDraftWorkspace")===decodeURIComponent(routePrefix.split("/")[2]);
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
      if(dom?.id && (!turn.desktop_submit_action_error ||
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
  const approval=["permission","permission-deny"].includes(job.scenario_id);
  if(approval){
    assert(job.permission_mode==="default" && !job.attachments.length && path.isAbsolute(job.approval_file),"审批专项需要默认权限及独立目录下的单个真实夹具");
    const target=await realpath(job.approval_file),relative=path.relative(await realpath(job.workspace),target);
    assert(relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative),"审批样本必须位于工作区外");
    assert(["approval-read.txt","approval-only.txt"].includes(path.basename(target)) && (await lstat(target)).isFile() &&
      (await readdir(path.dirname(target))).length===1,"审批样本目录或文件不符");
  }
  await measureDesktopStage(row,"attachments",()=>addFiles(client,job,signal,row.scenario_evidence,draftRoute,ws.id));
  if(job.attachments.length)await onCheckpoint?.("attachments-staged",{workspaceId:ws.id,files:row.scenario_evidence.in_draft});
  await measureDesktopStage(row,"permission",()=>setDraftPermission(client,job.permission_mode,signal,draftRoute));
  let priorSession;
  let prompts=job.prompts;
  if(approval)prompts=[(prompts[0]??"请委派子任务读取审批测试文件。")+"\n用内置 general 子任务，仅使用 read 读取此夹具 "+job.approval_file+"。审批被拒绝时返回失败原因，禁止另走其他路径。"];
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
    const before=await measureDesktopStage(row,"editor",async()=>{
      const state=await readPage(client,signal,(card,findPreparationFailures,findResend)=>({
        users:[...document.querySelectorAll('[data-message-role="user"][data-message-id]')].map(el=>el.dataset.messageId),
        modelRejected:[...document.querySelectorAll(card)].some(el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]')),
        preparationFailed:findPreparationFailures().length>0,
        existingResend:findResend(null),
      }),modelRejection,firstSendPreparationFailures,unsubmittedResendButton);
      if(!resend)await preparePrompt(client,activeRoute,prompt,signal,turn);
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
      const candidates=submittedRequests(current);
      updateSessionCreation(turn,current.creation);
      markSubmissionCheckpoint(turn,candidates);
      reconcileSubmission(turn,candidates);
      if(resend && resend.activity().prompts.some(request=>request.messageID===resend.messageID || request.started_at<turn.submitted_at)){
        turn.submission_correlation="ambiguous-http";
      }
      if(acceptance)updateHttpAcceptance(acceptance,turn);
      if(turn.sessionId)turn.network=network.slice(netStart).filter(request=>request.method!=="OPTIONS" && request.sessionId===turn.sessionId);
    };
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
        const draft=resend
          ? await inRoute(client,activeRoute,unsubmittedResendButton,resend.messageID,true)
          : await inRoute(client,activeRoute,draftTextOrSubmit,input,prompt.replace(/\r\n/g,"\n"),true);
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
    const checkResend=async()=>{
      if(resend || !previousSession || !Number.isFinite(turn.desktop_submit_action_returned_at) ||
        turn.submission_correlation==="ambiguous-http" || turn.operationId || activity().prompts.length)return;
      const messageID=await readSubmittedTurnDom(client,signal,turn,(route,id,findResend)=>
        location.hash.split("?")[0]===route ? findResend(id) : null,activeRoute,turn.messageID??null,unsubmittedResendButton);
      if(typeof messageID!=="string" || messageID===before.existingResend || before.users.includes(messageID))return;
      let messages;
      try{
        messages=await readEngine("/session/"+encodeURIComponent(previousSession)+"/message",signal);
      }catch(error){
        signal.throwIfAborted();
        if(isEngineObservationTimeout(error))return;
        throw error;
      }
      if(!Array.isArray(messages) || messages.some(message=>message.info?.id===messageID) || activity().prompts.length)return;
      throw Object.assign(Error("本轮在派发前结束，重新发送原草稿"),{
        code:"DESKTOP_RESEND_CONFIRMED",resend:{messageID,activity,submittedAt:turn.submitted_at},
      });
    };
    const sid=await measureDesktopStage(row,"desktop-user-message",async()=>{
      try{
        return await observeSubmittedUser(context,turn,activity,before,prompt,draftRoute,previousSession,checkResend);
      }finally{
        sampleSubmission();
      }
    });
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
      const now=Date.now();
      if(!stalledApprovalSince){stalledApprovalSince=now;stalledApprovalId=pending.requestId??null;}
      const elapsed=now-stalledApprovalSince;
      if(elapsed>=stalledApprovalBudgetMs){
        turn.stalled_approval={requestId:pending.requestId??stalledApprovalId,permission_mode:job.permission_mode??null,
          detected_at:stalledApprovalSince,elapsed_ms:elapsed};
        await save();
        const label=job.permission_mode==="full"
          ? "完全访问模式下审批卡片持续挂起未自动放行"
          : "非审批用例出现审批卡片持续挂起未处理";
        throw Object.assign(Error(label+"（等待 "+Math.round(elapsed/1000)+"s"+
          (turn.stalled_approval.requestId?"，"+turn.stalled_approval.requestId:"")+"）"),
          {code:"PERMISSION_AUTO_RESOLVE_STALLED"});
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
    const readReply=async(scope=signal)=>{
      if(!terminal && !turn.operationId)await checkResend();
      turn.engine_reply_reads=(turn.engine_reply_reads??0)+1;
      const observed=await readEngineForPoll(readEngine,"/session/"+encodeURIComponent(sid)+"/message",scope,turn,save);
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
      if(reply?.info.error)throw Error("引擎返回错误 "+JSON.stringify(reply.info.error).slice(0,800));
      if(approval && !terminalReply(reply) && !row.scenario_evidence.approval)await maybeApprove(context,sid,turn,messages);
      return reply;
    };
    const final=await measureDesktopStage(row,"engine-and-desktop-reply",()=>until(signal,async()=>{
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
          const receipt=findPromptReceipt(activity().prompts,ws.id,turn);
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
          const pending=await readSubmittedTurnDom(client,signal,turn,route=>{
            if(location.hash.split("?")[0]!==route)return null;
            const visible=el=>el.getClientRects().length && !el.closest('[aria-hidden="true"]');
            const el=[...document.querySelectorAll('[data-permission-request-id], [data-testid="sandbox-approval-panel"]')].find(visible);
            return el ? {requestId:el.getAttribute("data-permission-request-id")||null} : null;
          },draftRoute+"/"+encodeURIComponent(sid));
          await checkStalledApproval(pending);
        }
        return;
      }
      const beforeTimeouts=turn.cdp_read_timeouts;
      const visual=await readSubmittedTurnDom(client,readbackSignal??signal,turn,(id,route,panel,userId,watchApproval)=>{
        if(location.hash.split("?")[0]!==route)return {differentRoute:true};
        const users=[...document.querySelectorAll(panel+' [data-message-role="user"][data-message-id]')]
          .filter(n=>n.getClientRects().length && !n.closest('[aria-hidden="true"]'));
        if(users.at(-1)?.dataset.messageId!==userId)return null;
        const selector=panel+' [data-message-role="assistant"][data-message-id="'+CSS.escape(id)+'"] .markdown-content.prose';
        const prose=[...document.querySelectorAll(selector)].filter(n=>n.getClientRects().length && !n.closest('[aria-hidden="true"]')).map(n=>n.innerText).join("\n");
        let pendingApproval=null;
        if(watchApproval){
          const el=[...document.querySelectorAll('[data-permission-request-id], [data-testid="sandbox-approval-panel"]')]
            .find(n=>n.getClientRects().length && !n.closest('[aria-hidden="true"]'));
          if(el)pendingApproval={requestId:el.getAttribute("data-permission-request-id")||null};
        }
        return {text:prose,stopped:![...document.querySelectorAll('button[aria-label="停止"]')].some(b=>b.getClientRects().length),pendingApproval};
      },last.info.id,draftRoute+"/"+encodeURIComponent(sid),activeTranscript,turn.messageID,!approval);
      if(visual?.differentRoute)throw Object.assign(Error("已离开原测试会话，停止读取本轮桌面正文"),
        {blocked:true,code:"DESKTOP_REPLY_ROUTE_CHANGED"});
      if(!terminal){lastApprovalProbeAt=Date.now();await checkStalledApproval(visual?.pendingApproval??null);}
      if(terminal)await checkReadbackDeadline();
      if(!terminal && visual?.text)visibleRunningId=last.info.id;
      if(visual?.text&&!turn.first_visible_observed_at){turn.first_visible_observed_at=Date.now();turn.visible_text=visual.text;await save();}
      if(terminal && beforeTimeouts!==turn.cdp_read_timeouts){
        consecutiveTimeouts++;
        const pause=Math.min(2000,300*consecutiveTimeouts)-300;
        if(pause)await sleep(pause,undefined,{signal:readbackSignal});
      }else consecutiveTimeouts=0;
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
    },"未取得本轮引擎终态与界面正文",job.timeout_s*1000).catch(async error=>{
      const readback=turn.desktop_reply_readback;
      if(!readback)throw error;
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
    })).finally(sampleSubmission);
    assert(turn.submission_correlation!=="ambiguous-http","本轮请求回执与桌面用户消息无法唯一关联");
    turn.text=replyText(final.last);
    Object.assign(turn.desktop_reply_readback,{status:"confirmed",ended_at:Date.now()});
    turn.visible_text=final.visual.text;turn.assistant_message_id=final.last.info.id;
    turn.ended_at=Date.now();turn.status="completed";turn.desktop_submit_state="settled";
    await save();
    if(switchResult?.listEvidence)await recordResultVerification(row,'工作区往返列表回执',()=>switchResult.listEvidence);
    await recordResultVerification(row,'产物快照',async()=>{turn.outputs=await inventory(job.output_dir);});
    if(approval){
      const verificationSignal=AbortSignal.any([signal,AbortSignal.timeout(5000)]);
      await recordResultVerification(row,'审批响应与原子调用核验',()=>verifyApproval({
        ...context,readEngine:route=>readEngine(route,verificationSignal),
      }));
    }
    await save();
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
  const readOnce=()=>evaluate(client,pageExpression(read,args),{timeoutMs:5000,signal});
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
