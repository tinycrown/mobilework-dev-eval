import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { evaluate } from "./lib-cdp.mjs";
import { maybeApprove, verifyApproval } from "./unified-approval.mjs";
import { switchWhileRunning, verifyWorkspaceTurn } from "./unified-workspace-active.mjs";

const input='[contenteditable="true"][data-lexical-editor="true"]';
const fileInput='div:has(> div [data-composer-toolbar-items]) > input[type="file"][multiple]';
function page(client,fn,...args){return evaluate(client,"("+fn.toString()+")("+args.map(v=>JSON.stringify(v)).join(",")+")",{timeoutMs:5000});}
function inRoute(client,route,fn,...args){
  const expression="(()=>{if(location.hash!=="+JSON.stringify(route)+")throw Error('当前窗口已离开本题会话');return ("+fn.toString()+")("+args.map(v=>JSON.stringify(v)).join(",")+");})()";
  return evaluate(client,expression,{timeoutMs:5000});
}
async function until(signal,fn,label,budget=30000){
  const end=Date.now()+budget;
  do{signal.throwIfAborted();const value=await fn();if(value)return value;await sleep(300,undefined,{signal});}while(Date.now()<end);
  throw Error(label+"，等待超时");
}
function labels(sel){
  const root=document.querySelector(sel)?.parentElement?.parentElement;
  return [...(root?.querySelectorAll("div.truncate.font-medium")??[])].filter(n=>n.getClientRects().length &&
    n.parentElement?.parentElement?.querySelector(":scope > button[title]")).map(el=>el.textContent.trim()).sort();
}
async function addFiles(client,job,signal,evidence,route){
  const paths=job.attachments;
  if(!paths.length)return;
  const root=await realpath(job.input_dir);
  for(const f of paths){
    assert(path.isAbsolute(f),"附件须为绝对路径");
    const rel=path.relative(root,await realpath(f));
    assert(rel && !rel.startsWith(".."+path.sep) && rel!==".." && !path.isAbsolute(rel) && (await stat(f)).isFile(),"附件不在本题输入目录");
  }
  const names=paths.map(f=>path.basename(f)).sort();
  assert.equal(await inRoute(client,route,s=>document.querySelectorAll(s).length,fileInput),1,"无法定位本轮附件控件");
  const {root:doc}=await client.send("DOM.getDocument");
  const {nodeId}=await client.send("DOM.querySelector",{nodeId:doc.nodeId,selector:fileInput});
  assert(nodeId,"附件输入控件已变化");
  await inRoute(client,route,()=>true);
  await client.send("DOM.setFileInputFiles",{nodeId,files:paths});
  await until(signal,async()=>JSON.stringify(await page(client,labels,fileInput))===JSON.stringify(names),"草稿未出现全部附件");
  evidence.in_draft=names;

}

async function permission(client,mode,signal,route){
  const label=mode==="full"?"完全访问权限":"默认权限";
  const sel='button[aria-label="权限"]';
  if(await inRoute(client,route,(s,l)=>document.querySelector(s)?.innerText.trim().includes(l),sel,label))return;
  assert(await inRoute(client,route,s=>{const b=document.querySelector(s);if(!b||b.disabled)return false;b.click();return true;},sel),"新任务的权限选择器尚未就绪");
  await until(signal,()=>inRoute(client,route,l=>{
    const b=[...document.querySelectorAll("button[aria-pressed]")].find(el=>el.innerText.trim()===l);
    if(!b)return false;b.click();return true;
  },label),"未发现本题权限选项");
  await until(signal,()=>inRoute(client,route,(s,l)=>{
    const b=[...document.querySelectorAll('[role=dialog] button')].find(el=>el.innerText.trim()==="同意并开启");if(b)b.click();
    return document.querySelector(s)?.innerText.trim().includes(l);
  },sel,label),"未确认新任务权限");
}

async function inventory(dir){
  const items=[];
  async function walk(d){for(const file of await readdir(d,{withFileTypes:true})){
    const loc=path.join(d,file.name);
    if(file.isDirectory()&&!file.isSymbolicLink()){await walk(loc);continue;}
    if(!file.isFile())continue;
    const hash=createHash("sha256");let size=0;for await (const chunk of createReadStream(loc)){size+=chunk.length;hash.update(chunk);}
    items.push({name:path.relative(dir,loc),bytes:size,sha256:hash.digest("hex")});
  }}
  await walk(dir);return items;
}
export async function exerciseDesktopJob(context){
  const {job,row,ws,peer,client,signal,readEngine,save,network=[]}=context;
  if(job.scenario_id && !["workspace-switch-mid-turn","permission","permission-deny"].includes(job.scenario_id))
    throw Object.assign(Error("当前 public 客户端未接入该专项的操作及验收 "+job.scenario_id),{blocked:true});
  const draftRoute="#/workspace/"+encodeURIComponent(ws.id)+"/session";
  await page(client,h=>{if(location.hash!==h)location.hash=h;},draftRoute);
  await until(signal,()=>page(client,(s,h)=>location.hash===h&&!!document.querySelector(s)&&!document.querySelector(s).innerText.trim(),input,draftRoute),"未进入本题空白草稿");
  row.workspaceId=ws.id;row.scenario_evidence={};
  const approval=["permission","permission-deny"].includes(job.scenario_id);
  if(approval){
    assert(job.permission_mode==="default" && !job.attachments.length && path.isAbsolute(job.approval_file),"审批专项需要默认权限及独立目录下的单个真实夹具");
    const target=await realpath(job.approval_file),relative=path.relative(await realpath(job.workspace),target);
    assert(relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative),"审批样本必须位于工作区外");
    assert(["approval-read.txt","approval-only.txt"].includes(path.basename(target)) && (await lstat(target)).isFile() &&
      (await readdir(path.dirname(target))).length===1,"审批样本目录或文件不符");
  }
  await addFiles(client,job,signal,row.scenario_evidence,draftRoute);
  await permission(client,job.permission_mode,signal,draftRoute);
  let priorSession;
  let prompts=job.prompts;
  if(approval)prompts=[(prompts[0]??"请委派子任务读取审批测试文件。")+"\n用内置 general 子任务，仅使用 read 读取此夹具 "+job.approval_file+"。审批被拒绝时返回失败原因，禁止另走其他路径。"];
  assert(prompts.length,"缺少本题提示词");
  for(const [i,prompt] of prompts.entries()){
    const started=Date.now(),turn={prompt,index:row.turns.length+1,status:"running",started_at:started,operationId:null,operation_id_source:null};
    row.turns.push(turn);await save();
    const existing=await page(client,()=>[...document.querySelectorAll('[data-message-role="user"][data-message-id]')].map(el=>el.dataset.messageId));
    const activeRoute=priorSession?draftRoute+"/"+encodeURIComponent(priorSession):draftRoute;
    await until(signal,()=>inRoute(client,activeRoute,(s,t)=>{
      const el=document.querySelector(s);if(!el)return false;
      if(el.innerText.trim()!==t.trim()){
        el.focus();const a=getSelection(),r=document.createRange();r.selectNodeContents(el);a.removeAllRanges();a.addRange(r);
        document.execCommand("insertText",false,t);return false;
      }
      return !!document.querySelector('button[aria-label="运行任务"]:not(:disabled)');
    },input,prompt),"有效草稿或发送入口未就绪");
    const netStart=network.length;
    turn.submitted_at=Date.now();
    await inRoute(client,activeRoute,()=>{const b=document.querySelector('button[aria-label="运行任务"]:not(:disabled)');if(!b)throw Error("发送按钮已变化");b.click();});
    const observed=await until(signal,()=>page(client,(prior,needle)=>{
      const nodes=[...document.querySelectorAll('[data-session-messages] [data-message-role="user"][data-message-id]')]
        .filter(el=>el.getClientRects().length && !prior.includes(el.dataset.messageId));
      if(nodes.length!==1||!nodes[0].innerText.replace(/\s+/g," ").includes(needle))return null;
      return {id:nodes[0].dataset.messageId,route:location.hash};
    },existing,prompt.trim().replace(/\s+/g," ").slice(0,45)),"本轮用户消息与路由未关联",60000);
    assert(observed.route.startsWith(draftRoute+"/"),"本轮会话没有进入指定工作区");
    const sid=decodeURIComponent(observed.route.slice(draftRoute.length+1).split(/[?#]/)[0]);
    assert(/^ses_[\w-]+$/.test(sid)&&(!priorSession||sid===priorSession),"续轮会话发生变化");
    priorSession=sid;turn.sessionId=sid;turn.messageID=observed.id;await save();
    if(job.scenario_id==="workspace-switch-mid-turn")await switchWhileRunning(context,turn,draftRoute);
    let messages;
    const final=await until(signal,async()=>{
      messages=await readEngine("/session/"+encodeURIComponent(sid)+"/message");
      assert(Array.isArray(messages),"引擎消息列表格式不符");
      if(approval && !row.scenario_evidence.approval)await maybeApprove(context,sid,turn,messages);
      const answers=messages.filter(m=>m.info?.role==="assistant"&&m.info?.parentID===turn.messageID);
      const last=answers.at(-1);if(!last)return;
      const visual=await page(client,id=>{
        const el=document.querySelector('[data-message-role="assistant"][data-message-id="'+CSS.escape(id)+'"]');
        if(!el?.getClientRects().length)return null;
        const prose=[...el.querySelectorAll(".markdown-content.prose")].filter(n=>n.getClientRects().length).map(n=>n.innerText).join("\n");
        return {text:prose,stopped:!document.querySelector('button[aria-label="停止"]')};
      },last.info.id);
      if(visual?.text&&!turn.first_visible_observed_at){turn.first_visible_observed_at=Date.now();turn.visible_text=visual.text;await save();}
      if(last.info.error)throw Error("引擎返回错误 "+JSON.stringify(last.info.error).slice(0,800));
      if(!last.info.time?.completed||!last.info.finish||["tool-calls","unknown"].includes(last.info.finish)||!visual?.stopped||!visual.text)return;
      return {last,visual,answers};
    },"未取得本轮引擎终态与界面正文",job.timeout_s*1000);
    turn.text=final.last.parts.filter(p=>p.type==="text"&&!p.synthetic&&!p.ignored).map(p=>p.text).join("");
    turn.visible_text=final.visual.text;turn.assistant_message_id=final.last.info.id;
    turn.network=network.slice(netStart).filter(e=>e.sessionId===sid);
    const submit=turn.network.find(n=>n.method==="POST" && /\/(prompt_async|message)$/.test(n.path) && (!n.messageID || n.messageID===turn.messageID));
    turn.operationId=submit?.operationId??null;turn.submit_request_id=submit?.request_id??null;
    turn.operation_id_source=turn.operationId?"request_header":null;
    turn.ended_at=Date.now();turn.status="completed";turn.outputs=await inventory(job.output_dir);await save();
    if(approval)await verifyApproval(context);
    if(job.scenario_id==="workspace-switch-mid-turn")verifyWorkspaceTurn(row,turn);
  }
}
