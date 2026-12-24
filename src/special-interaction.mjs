import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { evaluate, evaluateReadOnly, isCdpUnavailable } from './lib-cdp.mjs';
import { exerciseDesktopJob } from './dev-turn.mjs';
import { exactDesktopTerminal, exactDesktopUser, isEngineObservationTimeout, readEngineForPoll } from './dev-observation.mjs';
import { cleanText, errorDetail, saveJson } from './storage.mjs';
import { assertPromptDispatch, nonDispatch, validOperationId } from './submission-receipt.mjs';

const requiredText=['MW-TEST-021','SKILL-3751'];
const teamChecks=['专家目录与当前引擎均可用的团长及两位成员','同一父用户消息的两次成功委派','两位登记成员各自在独立子会话完成','团长完成包含交付日期和审批风险的汇总'];
const skillChecks=['本题工作区发现指定内容的 qa-receipt 技能','同轮真实加载该技能并读取工单','交付的 receipt.md 内容和登记路径均正确','在本题会话点击交付卡并在工作台打开同一文件'];
const textParts=message=>(message?.parts??[]).filter(p=>p.type==='text'&&!p.ignored&&!p.synthetic).map(p=>p.text??'').join('\n');
const terminalInfo=info=>info?.role==='assistant' && info.time?.completed && !info.error && info.finish && !['tool-calls','unknown','error'].includes(info.finish);
const terminal=m=>terminalInfo(m?.info);
const toolsIn=messages=>messages.flatMap(m=>(m.parts??[]).filter(p=>p.type==='tool').map(p=>({...p,assistantId:m.info.id})));
const digest=data=>createHash('sha256').update(data).digest('hex');
const exec=promisify(execFile);
const mark=(s,i,ok,detail)=>Object.assign(s.checks[i],{status:ok?'passed':'failed',...(detail?{detail}:{})});
const sessionId=id=>typeof id==='string'&&/^ses_[\w-]+$/.test(id);

function missingCheck(s,index,message,error) {
  Object.assign(s.checks[index],{status:'unverified',detail:message,...(error && {error:errorDetail(error)})});
}

async function poll(signal,waitMs,what,fn) {
  const end=Date.now()+waitMs;
  do {
    signal.throwIfAborted();
    const value=await fn();
    if(value)return value;
    await delay(600,undefined,{signal});
  }while(Date.now()<end);
  throw Object.assign(Error(what+'等待超时'),{name:'TimeoutError'});
}

export function selectTeam(entries,agents) {
  const available=new Map(agents.filter(a=>!a.disabled).map(a=>[a.id??a.name,a]));
  const choices=entries.filter(e=>e.packageType==='team' && ['primary','all'].includes(available.get(e.primaryAgentId)?.mode))
    .map(e=>({id:e.id,name:e.name,lead:e.primaryAgentId,revision:e.packageRevision??null,
      members:[...new Set(e.subagentIds??[])].filter(id=>id!==e.primaryAgentId&&['subagent','all'].includes(available.get(id)?.mode))}))
    .filter(e=>e.members.length>=2);
  return choices.sort((a,b)=>a.members.length-b.members.length||a.id.localeCompare(b.id))[0];
}

// Engine-supported project roles are available only inside this fresh QA workspace.
// Stage them before registration, so the first /agent call observes the same snapshot as the turn.
async function stageTeam(job) {
  const id='qa-team-'+job.run_id.replace(/-/g,'').slice(0,10);
  const lead=id+'-lead';
  const members=[id+'-extract',id+'-risk'];
  const dir=path.join(job.workspace,'.mobile-coder','agents');
  await mkdir(dir,{recursive:true});
  const roles=[[lead,'primary','拆解题面，分别委派两位指定成员；收到各自结果后用中文汇总。'],
    [members[0],'subagent','从给出的短句抽取事项、截止时间，仅根据题面简短回答。'],
    [members[1],'subagent','评估给出的短句中的审批风险，仅根据题面简短回答。']];
  const hashes={};
  for (const [name,mode,instruction] of roles) {
    const permission=mode==='primary'?'permission:\n  subagent:\n    "*": deny\n    "'+members[0]+'": allow\n    "'+members[1]+'": allow\n':'';
    const body='---\nname: '+name+'\nmode: '+mode+'\ndescription: '+instruction+'\n'+permission+
      'options:\n  expert:\n    type: team\n    teamId: '+id+'\n    leadAgent: '+lead+'\n    role: '+(mode==='primary'?'lead':'member')+'\n---\n'+instruction+'\n';
    await writeFile(path.join(dir,name+'.md'),body,{encoding:'utf8',flag:'wx'});
    hashes[name]=digest(body);
  }
  return {id,name:'QA 事项与风险专家团',lead,members,hashes};
}

function samePath(a,b) {return typeof a==='string'&&typeof b==='string'&&path.relative(path.resolve(a),path.resolve(b))==='';}
export async function sessionPlacement(session,workspace) {
  const root=await realpath(workspace), result={sessionId:session.id,expectedDirectory:root,actualDirectory:session.directory??null,matched:false};
  if(!sessionId(session.id)||typeof session.directory!=='string'||!path.isAbsolute(session.directory))return result;
  const actual=await realpath(session.directory).catch(()=>null);
  if(!actual)return result;
  if(samePath(actual,root))return {...result,matched:true,mode:'workspace-root'};
  const rel=path.relative(root,actual);
  if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))return result;
  const map=await readFile(path.join(root,'.mobilework-sessions.json'),'utf8').then(JSON.parse).catch(()=>null);
  const bound=map?.version===1?map.sessions?.[session.id]:null;
  if(typeof bound!=='string'||path.isAbsolute(bound)||bound.split(/[\\/]/).includes('..'))return result;
  return {...result,mappedDirectory:bound,matched:samePath(actual,path.resolve(root,bound)),mode:'product-session-directory'};
}
function source(job,name) {
  const match=job.inputs.filter(i=>i.source===name);
  if(match.length!==1)throw Error('专项输入缺少固定素材 '+name);
  return match[0];
}
async function stageSkill(job) {
  const entries=[[source(job,'03-skills/inputs/qa-receipt/SKILL.md'),path.join(job.workspace,'.mobile-coder','skills','qa-receipt','SKILL.md')],
    [source(job,'01-files/inputs/work-order.txt'),path.join(job.input_dir,'work-order.txt')]];
  for(const [input,target] of entries){
    await mkdir(path.dirname(target),{recursive:true});
    if(!samePath(input.path,target))await copyFile(input.path,target,1);
    if(digest(await readFile(target))!==input.sha256)throw Error('专项素材 SHA-256 不匹配');
  }
  return {skillFile:entries[0][1],skillSha:entries[0][0].sha256,orderFile:entries[1][1],orderSha:entries[1][0].sha256};
}

export async function directPromptRequest(clientRoot,prompt) {
  const {withStablePromptIds}=await import(pathToFileURL(path.join(clientRoot,'packages/types/src/prompt-request-id.mjs')).href);
  return withStablePromptIds([{type:'text',text:prompt}]);
}

export function recordDirectReceipt(turn,workspaceId,receipt) {
  if (receipt?.status!==204){
    turn.submission_http_status=receipt?.status??null;
    return;
  }
  if (receipt.workspaceId!==workspaceId||receipt.sessionId!==turn.sessionId||receipt.messageID!==turn.messageID){
    turn.submission_receipt_mismatch=true;
    turn.submission_correlation='ambiguous-http';
    return;
  }
  turn.submission_http_status=204;
  if(receipt.run_recovery)turn.run_recovery=receipt.run_recovery;
  if (Number.isFinite(receipt.response_at)) turn.submission_http_response_at=receipt.response_at;
  const operationId=!nonDispatch(receipt)&&receipt.operation_id_source==='response_header'&&validOperationId(receipt.operationId)?receipt.operationId:null;
  turn.submission_receipt={status:204,workspaceId,sessionId:turn.sessionId,messageID:turn.messageID,
    ...(Number.isFinite(receipt.response_at)?{response_at:receipt.response_at}:{}),
    partIds:turn.submitted_part_ids,operationId,operation_id_source:operationId?'response_header':null,engineMessageObserved:false};
  if(receipt.run_recovery)turn.submission_receipt.run_recovery=receipt.run_recovery;
  if(receipt.operation_header)turn.submission_receipt.operation_header=receipt.operation_header;
  turn.submission_correlation='http';
  if(nonDispatch(receipt))return;
  turn.desktop_submit_state='accepted';
}

export function observeDirectUser(messages,turn) {
  if (nonDispatch(turn) || !exactDesktopUser(messages,turn)) return false;
  turn.engine_user_message_verified_at??=Date.now();
  if (turn.submission_receipt){
    turn.submission_receipt.engineMessageObserved=true;
    turn.operationId=turn.submission_receipt.operationId;
    turn.operation_id_source=turn.submission_receipt.operation_id_source;
  }
  if (turn.submission_correlation!=='ambiguous-http') {
    turn.submission_correlation=turn.submission_receipt?'http+engine':'engine';
  }
  return true;
}

const uncertainTransportCodes=new Set(['ECONNRESET','ECONNABORTED','EPIPE','ETIMEDOUT','UND_ERR_SOCKET']);
function submissionIsUncertain(error) {
  return isEngineObservationTimeout(error) || [500,502,503,504].includes(error?.httpStatus) ||
    uncertainTransportCodes.has(error?.code) || uncertainTransportCodes.has(error?.cause?.code);
}

export async function submitDirectPrompt(ctx,sid,prompt,{agent,permissionMode}) {
  const {engineWrite,signal,row,save,ws,clientRoot}=ctx;
  const request=await directPromptRequest(clientRoot,prompt);
  const started=Date.now();
  const turn={index:row.turns.length+1,status:'running',started_at:started,submitted_at:started,sessionId:sid,
    messageID:request.messageID,submitted_part_ids:request.parts.map(part=>part.id),
    prompt,tools:[],transport:'desktop-workspace-service',submit_channel:'desktop-loopback-engine',desktop_submit_state:'attempted'};
  row.turns.push(turn);
  await save();
  if (signal.aborted){
    turn.desktop_submit_state='not-submitted';
    await save();
    signal.throwIfAborted();
  }
  try {
    const receipt=await engineWrite('/session/'+encodeURIComponent(sid)+'/prompt_async',
      {...request,model:{providerID:'mw-auto',modelID:'auto'},...(agent?{agent}:{}),permissionMode},{receipt:true});
    recordDirectReceipt(turn,ws.id,receipt?{...receipt,response_at:receipt.response_at??Date.now()}:receipt);
    assertPromptDispatch(turn);
  } catch(error) {
    turn.submission_error=errorDetail(error);
    const uncertain=submissionIsUncertain(error);
    if (!uncertain && [400,401,403,404,405,413,415,422].includes(error?.httpStatus)){
      turn.desktop_submit_state='not-submitted';
      turn.submission_http_status=error.httpStatus;
    }
    await save();
    if (signal.aborted || !uncertain) throw error;
  }
  await save();
  return turn;
}

async function ask(ctx,prompt,agent) {
  const {engineWrite,readEngine,signal,job,row,save}=ctx;
  const session=await engineWrite('/session',{title:'QA '+job.case_id+' '+job.run_id});
  if(!sessionId(session?.id))throw Error('创建题目会话未返回有效 ID');
  row.special.sessionPlacement=await sessionPlacement(session,job.workspace);
  await save();
  if(!row.special.sessionPlacement.matched)throw Error('新会话工作目录与本题不符，未发送提示词');
  const sid=session.id;
  const turn=await submitDirectPrompt(ctx,sid,prompt,{agent,permissionMode:job.permission_mode==='full'?'yolo':'normal'});
  if(turn.submission_receipt)row.special.submission=turn.submission_receipt;
  await save();
  return poll(signal,job.timeout_s*1000,'引擎完成本轮',async()=>{
    const observed=await readEngineForPoll(readEngine,'/session/'+encodeURIComponent(sid)+'/message',signal,turn,save);
    if(!observed)return null;
    const {data:messages}=observed;
    if(!Array.isArray(messages))throw Error('消息回执缺少列表');
    const alreadyVerified=turn.engine_user_message_verified_at;
    if(!observeDirectUser(messages,turn))return null;
    if(!alreadyVerified)await save();
    const final=exactDesktopTerminal(messages,turn);
    if(!final)return null;
    const at=Date.now();
    const failed=!!final.info.error || final.info.finish==='error';
    Object.assign(turn,{engine_terminal_verified_at:at,engine_terminal_verified_assistant_id:final.info.id,
      assistant_message_id:final.info.id,desktop_submit_state:'settled',status:failed?'failed':'completed',ended_at:at});
    if(failed)turn.reason='父轮引擎返回错误 '+(final.info.error?.name??'unknown');
    await save();
    if(failed)throw Error(turn.reason);
    const replies=messages.filter(m=>m.info?.role==='assistant'&&m.info.parentID===turn.messageID&&m.info.sessionID===sid&&!m.info.summary);
    return {sid,turn,replies,tools:toolsIn(replies),final};
  });
}

export function memberResult(part,child,messages,team,parentId) {
  const member=part.state?.input?.subagent_type,id=part.state?.metadata?.sessionId??part.state?.metadata?.sessionID;
  const users=messages.filter(m=>m.info?.role==='user'&&m.info.sessionID===id&&m.info.agent===member);
  const final=messages.filter(m=>m.info?.sessionID===id&&m.info.agent===member&&terminal(m)&&users.some(u=>u.info.id===m.info.parentID)).at(-1);
  return {member,childSessionId:id,callId:part.callID,parentAssistantId:part.assistantId,childParentId:child?.parentID,
    childUserMessageId:final?.info.parentID??null,childFinalId:final?.info.id??null,childFinish:final?.info.finish??null,
    passed:!!(team.members.includes(member)&&part.callID&&part.state?.status==='completed'&&sessionId(id)&&child?.id===id&&child?.parentID===parentId&&final&&textParts(final).trim())};
}

async function runTeam(ctx,fixture) {
  const {client,readEngine,row,job,save,signal}=ctx,s=row.special;
  s.catalog={installedTeams:null};
  let entries=[];
  try {
    const catalogSignal=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
    entries=await evaluateReadOnly(client,"(async()=>{const r=await window.__MOBILEWORK__.invoke('experts:catalogList');return (r?.entries??[]).filter(e=>e.packageType==='team').map(e=>({id:e.id,name:e.name,packageType:e.packageType,primaryAgentId:e.primaryAgentId,subagentIds:e.subagentIds,packageRevision:e.packageRevision}));})()",{awaitPromise:true,signal:catalogSignal});
    if(!Array.isArray(entries))throw Error('账号专家目录缺少团队列表');
    s.catalog.installedTeams=entries.length;
  } catch(error) {
    signal.throwIfAborted();
    entries=[];
    s.catalog.error=errorDetail(error);
  }
  await save();
  const discoverySignal=AbortSignal.any([signal,AbortSignal.timeout(60000)]);
  const localEntry={id:fixture.id,name:fixture.name,primaryAgentId:fixture.lead,subagentIds:fixture.members,packageType:'team'};
  let installed,local,localSince;
  try {
    await poll(discoverySignal,60000,'确认引擎专家角色',async()=>{
      const agents=(await readEngineForPoll(readEngine,'/agent',discoverySignal,s,save))?.data;
      if(!agents)return null;
      if(!Array.isArray(agents))throw Error('引擎专家角色回执缺少列表');
      installed=selectTeam(entries,agents);
      const localRoles=agents.filter(a=>a.options?.expert?.teamId===fixture.id&&a.options?.expert?.leadAgent===fixture.lead);
      local=selectTeam([localEntry],localRoles);
      Object.assign(s.catalog,{engineAgents:agents.length,localRolesDiscovered:!!local,workspaceTeamId:fixture.id,
        workspaceRoleIds:localRoles.map(a=>a.id??a.name),expectedWorkspaceRoleIds:[fixture.lead,...fixture.members]});
      // Prefer an installed team if it appears shortly after the fully bound local fixture.
      localSince=local ? localSince??Date.now() : undefined;
      return installed || (local && (!entries.length || Date.now()-localSince>=3000));
    });
  } catch(error) {
    signal.throwIfAborted();
    if(error.name!=='TimeoutError')throw error;
    s.catalog.discoveryError=errorDetail(error);
  }
  const team=installed??local;
  if(!team)throw Object.assign(Error('未在引擎角色发现窗口确认完整的已安装专家团或本题项目角色'),{blocked:true,code:'EXPERT_ROLES_UNCONFIRMED'});
  s.team={...team,source:installed?'installed-catalog':'workspace-fixture',...(!installed?{roleSha256:fixture.hashes}:{})};
  if(installed)mark(s,0,true,team.name);
  else {
    s.scope='本机工作区的项目级控制专家团与 prod 桌面引擎，模型会话通过本机工作区服务提交';
    s.checks[0].detail='当前引擎识别本题项目中的三个真实角色，账号已安装专家团前置未满足';
    s.missing.push('账号专家目录中的可用团队，仅验证了项目级控制团队');
  }
  await save();
  const [one,two]=team.members;
  const prompt=job.prompts[0]+'\n本轮选择专家团 '+team.name+'，事项抽取委派给 '+one+'，风险评估委派给 '+two+'。请使用真实子任务工具分别派发，各成员仅分析题面文字，完成后再汇总。';
  const {sid,turn,tools,final}=await ask(ctx,prompt,team.lead);
  const calls=tools.filter(p=>['subagent','task'].includes(p.tool)&&p.state?.status==='completed'&&[one,two].includes(p.state?.input?.subagent_type));
  const valid=calls.filter(p=>sessionId(p.state.metadata?.sessionId??p.state.metadata?.sessionID));
  s.parent={sessionId:sid,messageId:turn.messageID,finalId:final.info.id,agent:final.info.agent};
  mark(s,1,final.info.agent===team.lead&&new Set(valid.map(p=>p.callID).filter(Boolean)).size>=2&&new Set(valid.map(p=>p.state.input.subagent_type)).size===2);
  const summary=textParts(final);
  mark(s,3,final.info.agent===team.lead&&/周三|星期三|礼拜三/.test(summary)&&/审批/.test(summary)&&/未|待|风险|尚/.test(summary));
  s.children=await Promise.all(valid.map(async p=>{
    const childId=p.state.metadata.sessionId??p.state.metadata.sessionID;
    const childSignal=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
    const evidence={};
    try {
      const childRoute='/session/'+encodeURIComponent(childId);
      const readChild=route=>readEngineForPoll(readEngine,route,childSignal,evidence,async()=>{});
      const {data:info}=await poll(childSignal,8000,'读取子会话归属',()=>readChild(childRoute));
      if(info?.id!==childId || info.parentID!==sid)return memberResult(p,info,[],team,sid);
      return await poll(childSignal,8000,'取得原子会话终态',async()=>{
        const observed=await readChild(childRoute+'/message');
        if(!observed)return null;
        const {data:messages}=observed;
        if(!Array.isArray(messages))throw Error('子会话消息回执缺少列表');
        if(!messages.some(message=>message.info?.sessionID===childId&&terminal(message)))return null;
        return memberResult(p,info,messages,team,sid);
      });
    } catch(error) {
      ctx.campaignSignal?.throwIfAborted();
      return {member:p.state.input.subagent_type,childSessionId:childId,callId:p.callID,...evidence,error:errorDetail(error)};
    }
  }));
  const children=s.children.filter(child=>child.passed);
  if(s.children.some(child=>child.error))missingCheck(s,2,'部分子会话未取得可核验的原轮记录');
  else mark(s,2,new Set(children.map(c=>c.childSessionId)).size>=2&&new Set(children.map(c=>c.member)).size===2);
  await save();
}

export function registeredFile(part,filename,workspace) {
  if(part.tool!=='result_file'||part.state?.status!=='completed')return null;
  let receipt;
  try{receipt=typeof part.state.output==='string'?JSON.parse(part.state.output):part.state.output;}catch{return null;}
  if(receipt?.ok!==true || !Array.isArray(receipt.files))return null;
  return receipt.files.find(f=>typeof f.key==='string'&&typeof f.source==='string'&&samePath(path.resolve(workspace,f.source),filename))??null;
}

export function clickReceiptCard(hash,owner,userId) {
  if(location.hash.split('?')[0]!==hash)return false;
  const transcript=document.querySelector('[data-session-messages]');
  if(!transcript)return false;
  const visible=el=>el.getClientRects().length>0;
  const own=[...transcript.querySelectorAll('[data-message-role="assistant"][data-message-id]')].find(el=>el.dataset.messageId===owner&&visible(el));
  const users=[...transcript.querySelectorAll('[data-message-role="user"][data-message-id]')].filter(visible);
  // In the grouped React layout DeliverableList is a sibling of the individual
  // tool message. Only fall back to the transcript for this single-user-turn session.
  const group=own?.closest('[class~="group/message-group"]');
  const roots=[own,group,...(users.length===1&&users[0].dataset.messageId===userId?[transcript]:[])].filter(Boolean);
  for(const root of roots){
    const buttons=[...new Set([...root.querySelectorAll('div.truncate')].filter(e=>e.textContent.trim()==='receipt.md'&&visible(e))
      .map(label=>label.closest('div.cursor-pointer')).filter(el=>el&&root.contains(el)))];
    if(buttons.length!==1)continue;
    buttons[0].click();return true;
  }
  return false;
}

function pageExpression(fn,...args) {
  return '('+fn.toString()+')('+args.map(x=>JSON.stringify(x)).join(',')+')';
}

export function receiptTranscriptReady(hash,userId,assistantId) {
  if (location.hash.split('?')[0]!==hash) return false;
  const visible=element=>Boolean(element.getClientRects().length && !element.closest('[aria-hidden="true"]'));
  return [...document.querySelectorAll('[data-session-messages="true"]:not([aria-hidden="true"])')].some(transcript=>
    [...transcript.querySelectorAll('[data-message-role="user"][data-message-id]')].some(node=>node.dataset.messageId===userId&&visible(node)) &&
    [...transcript.querySelectorAll('[data-message-role="assistant"][data-message-id]')].some(node=>node.dataset.messageId===assistantId&&visible(node)));
}

export async function previewReceipt(ctx,owner,sid,userId,assistantId=owner) {
  const {client,ws,signal}=ctx;
  const route='#/workspace/'+encodeURIComponent(ws.id)+'/session/'+encodeURIComponent(sid);
  const read=expression=>evaluateReadOnly(client,expression,{signal});
  const transcript=pageExpression(receiptTranscriptReady,route,userId,assistantId);
  await poll(signal,25000,'本题会话原始消息',()=>read(transcript));
  const click=pageExpression(clickReceiptCard,route,owner,userId);
  try { await poll(signal,35000,'交付卡',()=>evaluate(client,'('+transcript+' && '+click+')',{signal})); }
  catch(error) {
    signal.throwIfAborted();
    // The card may already have opened. Reconcile only by observing the expected preview.
    if(!isCdpUnavailable(error))throw error;
    if(ctx.row?.special)ctx.row.special.previewClickError=errorDetail(error);
  }
  const preview=pageExpression((hash,codes)=>{
    if(location.hash.split('?')[0]!==hash)return null;
    const tabs=[...document.querySelectorAll('button[aria-label]')].filter(b=>b.getClientRects().length&&b.getAttribute('aria-label').includes('receipt.md')&&!b.closest('[data-session-messages]'));
    for(const tab of tabs){
      let panel=tab.parentElement;
      while(panel&&panel!==document.body&&!panel.querySelector('[data-session-messages]')){
        if(codes.every(code=>panel.innerText.includes(code)))return {name:'receipt.md',tabLabel:tab.getAttribute('aria-label'),values:codes};
        panel=panel.parentElement;
      }
    }
    return null;
  },route,requiredText);
  return poll(signal,25000,'工作台同文件预览',()=>evaluateReadOnly(client,preview,{signal}));
}

async function inspectSkillEngine(ctx,fixture,filename,turn) {
  const {readEngine,row,job,save,ws,signal}=ctx,s=row.special;
  const {sessionId:sid,messageID,assistant_message_id:assistantId}=turn;
  if (!sessionId(sid)) throw Error('桌面发送没有返回本题会话 ID');
  const receiptPath='turns/'+String(turn.index).padStart(2,'0')+'-engine.json';
  if (turn.engine_receipt!==receiptPath) throw Error('技能回合缺少引擎消息快照');
  const snapshot=JSON.parse(await readFile(path.join(job.folder,receiptPath),'utf8'));
  if (snapshot.sessionId!==sid||snapshot.messageID!==messageID||!Array.isArray(snapshot.messages)) {
    throw Error('引擎回执未绑定桌面原始用户消息及最终助手');
  }
  const user=snapshot.messages.find(message=>message.role==='user'&&message.sessionId===sid&&message.id===messageID);
  const expected=cleanText(turn.prompt.replace(/\r\n/g,'\n'));
  const promptPart=user?.parts?.find(part=>part.type==='text'&&part.text===expected);
  const replies=snapshot.messages.filter(message=>message.role==='assistant'&&message.sessionId===sid&&message.parentID===messageID);
  const final=replies.at(-1);
  if (!promptPart||final?.id!==assistantId||!terminalInfo(final)) {
    mark(s,1,false,'引擎回执未绑定桌面原始用户消息及最终助手');
    throw Error('引擎回执未绑定桌面原始用户消息及最终助手');
  }
  const session=await readEngine('/session/'+encodeURIComponent(sid),signal);
  s.sessionPlacement=await sessionPlacement(session??{},job.workspace);
  await save();
  if (session?.id!==sid||!s.sessionPlacement.matched) {
    mark(s,1,false,'桌面创建的会话目录与本题登记不符');
    throw Error('桌面创建的会话目录与本题登记不符');
  }

  s.engineTerminal={sessionId:sid,messageId:messageID,assistantId,receiptPath,observedAt:turn.engine_terminal_observed_at};
  const status=turn.submission_http_status??null;
  const operationId=status===204&&turn.submission_correlation==='http+dom'&&turn.operation_id_source==='response_header'&&
    validOperationId(turn.operationId) ? turn.operationId : null;
  s.submission={status,workspaceId:ws.id,sessionId:sid,messageID,
    partIds:promptPart.id?[promptPart.id]:[],operationId,operation_id_source:operationId?'response_header':null,
    engineMessageObserved:true,channel:'desktop'};
  const tools=replies.flatMap(({id,parts})=>parts.filter(part=>part.type==='tool').map(part=>({
    tool:part.name,callID:part.callId,state:part,assistantId:id,
  })));
  const skill=tools.find(p=>p.tool==='skill'&&p.state?.status==='completed'&&p.state.input?.name==='qa-receipt'&&String(p.state.output).includes(requiredText[1]));
  const aliasedSkill=!skill && tools.find(p=>p.tool!=='skill'&&p.state?.status==='completed'&&p.state.input?.name==='qa-receipt'&&String(p.state.output).includes(requiredText[1]));
  const cwd=s.sessionPlacement.actualDirectory;
  const order=tools.find(p=>p.tool==='read'&&p.state?.status==='completed'&&typeof p.state.input?.filePath==='string'&&
    samePath(path.resolve(cwd,p.state.input.filePath),fixture.orderFile)&&String(p.state.output).includes(requiredText[0]));
  const skillDetail=!skill && aliasedSkill ? '技能已加载，但工具名被记录为 '+aliasedSkill.tool+' 而非 skill' : undefined;
  mark(s,1,!!(skill?.callID&&order?.callID),skillDetail);
  s.actions={sessionId:sid,messageId:turn.messageID,skillCallId:skill?.callID??null,readCallId:order?.callID??null,
    ...(aliasedSkill?{aliasedSkillTool:aliasedSkill.tool,aliasedSkillCallId:aliasedSkill.callID}:{})};
  let body=null;
  try {
    const actual=await realpath(filename),root=await realpath(job.output_dir);
    if (samePath(actual,path.join(root,'receipt.md'))&&(await stat(actual)).size<1048576) body=await readFile(actual);
  } catch {}
  const delivery=tools.find(p=>registeredFile(p,filename,cwd));
  const file=delivery&&registeredFile(delivery,filename,cwd);
  mark(s,2,!!(delivery?.callID&&file&&body&&requiredText.every(code=>body.toString('utf8').includes(code))));
  if (body){
    const relative=path.relative(job.folder,filename).replaceAll('\\','/');
    if (!s.artifacts.includes(relative)) s.artifacts.push(relative);
  }
  s.sha256=body?digest(body):null;
  s.receipt=file?{key:file.key,target:file.target,callId:delivery.callID,assistantMessageId:delivery.assistantId}:null;
  await save();
}

async function inspectSkillPreview(ctx,turn) {
  const {row}=ctx,s=row.special;
  if (s.checks[2].status!=='passed') return;
  const engine=s.engineTerminal;
  if (engine?.sessionId!==turn.sessionId||engine?.messageId!==turn.messageID||
    engine?.assistantId!==turn.assistant_message_id||!s.receipt?.assistantMessageId) {
    mark(s,3,false,'桌面显示的最终助手与已核验的产物回执不一致');
    return;
  }
  s.preview=await previewReceipt(ctx,s.receipt.assistantMessageId,engine.sessionId,engine.messageId,engine.assistantId);
  mark(s,3,true);
}

async function runSkill(ctx,fixture) {
  const {readEngine,readWorkspace,row,job,save,ws,signal}=ctx,s=row.special;
  if (!samePath(ws.path,job.workspace)) throw Error('桌面注册的工作区目录与本题不符，未发送提示词');
  s.discovery={name:'qa-receipt',relativeFile:path.relative(job.workspace,fixture.skillFile),sha256:fixture.skillSha,found:false};
  const discoverySignal=AbortSignal.any([signal,AbortSignal.timeout(60000)]);
  try {
    await poll(discoverySignal,60000,'确认引擎技能目录中的 qa-receipt',async()=>{
      const catalog=(await readEngineForPoll(readEngine,'/skill',discoverySignal,s,save))?.data;
      if(!catalog)return null;
      if(!Array.isArray(catalog))throw Error('引擎技能目录回执缺少列表');
      const actual=catalog.find(e=>e.name==='qa-receipt'&&samePath(e.location,fixture.skillFile)&&
        e.scope!=='global'&&e.scope!=='builtin'&&typeof e.content==='string'&&e.content.includes(requiredText[1]));
      if(actual)Object.assign(s.discovery,{found:true,scope:actual.scope});
      return actual;
    });
  } catch(error) {
    signal.throwIfAborted();
    if(error.name!=='TimeoutError')throw error;
    missingCheck(s,0,'未在技能发现窗口确认本题安装的 qa-receipt 原件',error);
    throw Object.assign(error,{blocked:true,code:'SKILL_DISCOVERY_UNCONFIRMED'});
  }
  mark(s,0,true);
  await save();
  const filename=path.join(job.output_dir,'receipt.md');
  const prompt=job.prompts[0]+'\n工单为 '+fixture.orderFile+'。请通过 skill 加载 qa-receipt，读取工单，将 receipt.md 保存至 '+filename+
    '，并用 result_file 登记该文件。登记后，在回复正文中确认已交付。';
  const desktopJob={...job,prompts:[prompt]};
  row.prompts=desktopJob.prompts;
  await saveJson(path.join(job.folder,'job.json'),desktopJob);
  await save();
  await exerciseDesktopJob({...ctx,job:desktopJob,
    afterEngineTerminal:async turn=>{
      try {
        const scope=AbortSignal.any([signal,AbortSignal.timeout(5000)]);
        await inspectSkillEngine({...ctx,signal:scope},fixture,filename,turn);
      } catch(error) {
        signal.throwIfAborted();
        if(s.checks[1].status==='unverified')missingCheck(s,1,'未取得同轮技能及工单的核验收据',error);
        if(s.checks[2].status==='unverified')missingCheck(s,2,'未取得同轮产物登记的核验收据',error);
      }
      await save();
    },
    afterTurn:async turn=>{
      const preview=async()=>{
        try { await inspectSkillPreview({...ctx,signal:AbortSignal.any([signal,AbortSignal.timeout(60000)])},turn); }
        catch(error) { missingCheck(s,3,'同轮已结束，工作台预览未核验',error); }
      };
      const policy=async()=>{
        try {
          const scope=AbortSignal.any([signal,AbortSignal.timeout(4000)]);
          const status=await readWorkspace('/runtime-config/skills/application',scope);
          s.accountPolicy={state:status.state??null,desiredRevision:status.desiredRevision??null,appliedRevision:status.appliedRevision??null};
          if(!status.appliedRevision)s.missing.push('账号技能策略 appliedRevision');
        } catch(error) {
          s.accountPolicy={error:errorDetail(error)};
          s.missing.push('账号技能策略回执');
        }
      };
      await Promise.all([preview(),policy()]);
      ctx.campaignSignal?.throwIfAborted();
      await save();
    },
  });
}

export async function runSpecialInteraction(job,row,{config,getDesktop,signal,save}) {
  const skill=job.case_id==='INT-05';
  if(!skill&&job.case_id!=='INT-01')throw Error('未知交互专项 '+job.case_id);
  row.special={scope:skill?'本机工作区技能安装、prod 桌面发送、引擎工具与工作台预览':'当前客户端已安装专家团与 prod 桌面引擎，模型会话通过本机工作区服务提交',checks:(skill?skillChecks:teamChecks).map(label=>({label,status:'unverified'})),missing:[],artifacts:[]};
  await save();
  try{
    // Keep project skill/agent discovery bounded at this workspace, including
    // when the desktop product launches the engine in a per-session subdirectory.
    const workspace=await realpath(job.workspace), folder=await realpath(job.folder);
    if(!samePath(workspace,path.join(folder,'workspace')))throw Error('工作区不属于本题的独立目录');
    await exec('git',['init','--quiet','--template=',workspace],{windowsHide:true,timeout:10000,signal});
    const fixture=skill?await stageSkill(job):await stageTeam(job);
    row.special.setup=skill?{skillFile:path.relative(job.folder,fixture.skillFile),skillSha256:fixture.skillSha,
      orderFile:path.relative(job.folder,fixture.orderFile),orderSha256:fixture.orderSha}:
      {controlTeam:fixture.id,roleSha256:fixture.hashes};
    await save();
    const desktop=await getDesktop();
    await desktop.run(job,row,{signal,save,exercise:ctx=>{
      const context={...ctx,clientRoot:config?.clientRoot};
      return skill?runSkill(context,fixture):runTeam(context,fixture);
    }});
  }catch(error){
    row.special.lastError={name:error.name,message:error.message};
    throw error;
  }finally{
    for(const turn of row.turns)if(turn.engine_receipt&&!row.special.artifacts.includes(turn.engine_receipt))row.special.artifacts.push(turn.engine_receipt);
    if(row.turns.some(t=>t.submitted_at&&!t.operationId))row.special.missing.push(skill?'桌面提交 operationId':'本机引擎提交 operationId');
    const name='interaction-observations.json';
    await saveJson(path.join(job.folder,name),{caseId:job.case_id,workspaceId:row.workspaceId,observedAt:new Date().toISOString(),...row.special});
    row.special.artifacts.push(name);
    await save();
  }
}
