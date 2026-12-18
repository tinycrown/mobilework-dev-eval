import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanText, saveJson } from './storage.mjs';
import { verifyAutoCompaction, fixtureStream } from './special-compaction-threshold.mjs';
import { resolveModelProxy } from './special-model.mjs';
import { resolveBun } from './runtime-tools.mjs';
import { createEngineConnection } from './engine-connection.mjs';

const self=fileURLToPath(import.meta.url);
const sha=value=>createHash('sha256').update(value).digest('hex');
const load=async file=>JSON.parse(await readFile(file,'utf8'));
const moduleAt=(root,file)=>import(pathToFileURL(path.join(root,file)).href);
const endpoint=id=>'/session/'+encodeURIComponent(id);

export function scoreLedger(answer, expected) {
  let record;
  try { record=JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi,'')); } catch { record=null; }
  return Object.entries(expected).map(([field,value])=>{
    const actual=record?.[field];
    const same=Array.isArray(value)?Array.isArray(actual)&&JSON.stringify([...actual].sort())===JSON.stringify([...value].sort()):actual===value;
    return {field,expected:value,actual:actual??null,status:same?'correct':actual==null?'missing':'wrong'};
  });
}

async function modelObserver(proxy, state, signal, snapshot) {
  const address=new URL(proxy.baseURL+'/chat/completions');
  if(address.hostname!=='127.0.0.1'||address.protocol!=='http:')throw Error('仅接受已核对的本机模型代理');
  const server=createServer(async(req,res)=>{
    try {
      if(req.method!=='POST'||req.url!=='/chat/completions'){res.writeHead(404).end();return;}
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const raw=Buffer.concat(chunks),body=JSON.parse(raw),texts=JSON.stringify(body.messages??[]);
      if(body.model==='qa-history'){
        state.historyAcks=(state.historyAcks??0)+1;
        fixtureStream(res,body.model,'历史已记录。',120);return;
      }
      if(state.qualityProbe && state.requests.filter(r=>r.phase===state.phase).length>=12){
        state.callBudgetReached=state.phase;await snapshot();
        res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'QA phase model request budget exhausted'}}));return;
      }
      const roles=(body.messages??[]).map(m=>({role:m.role,text:typeof m.content==='string'?m.content:
        Array.isArray(m.content)?m.content.map(p=>p.text??'').join(''):''}));
      const doc=state.memory?.document?.content;
      const entry={phase:state.phase,sessionHeader:req.headers['x-session-id']??null,userMessageHeader:req.headers['x-msg-id']??null,
        ownMessageHeader:req.headers['x-mw-own-msg-id']??null,
        exactTargetQuestion:!!state.probeQuestion&&roles.some(m=>m.role==='user'&&m.text.trim()===state.probeQuestion.trim()),
        targetQuestionIncluded:!!state.probeQuestion&&roles.some(m=>m.role==='user'&&m.text.includes(state.probeQuestion)),
        signatureRoles:roles.filter(m=>state.signature&&m.text.includes(state.signature)).map(m=>m.role),
        fullDocRoles:roles.filter(m=>doc&&m.text.includes(doc)).map(m=>m.role),attempt:state.requests.length+1,at:Date.now(),model:body.model,
        promptSha256:sha(texts),containsSignature:!!state.signature&&texts.includes(state.signature),
        containsSummary:!!state.summary&&texts.includes(JSON.stringify(state.summary).slice(1,-1)),
        modelCallId:req.headers['x-model-call-id']??null,traceparent:req.headers.traceparent??null};
      state.requests.push(entry);await snapshot();
      const headers={'content-type':'application/json',authorization:'Bearer proxy'};
      for(const k of ['x-session-id','x-msg-id','x-mw-own-msg-id','traceparent','tracestate'])if(typeof req.headers[k]==='string')headers[k]=req.headers[k];
      const r=await fetch(address,{method:'POST',headers,body:raw,redirect:'error',signal});
      entry.httpStatus=r.status;await snapshot();
      res.writeHead(r.status,{'content-type':r.headers.get('content-type')??'application/json'});
      if(r.body)for await(const chunk of r.body)res.write(chunk);
      res.end();
    }catch{if(!res.headersSent)res.writeHead(502);res.end();}
  });
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
  return {url:'http://127.0.0.1:'+server.address().port,close(){server.closeAllConnections();return new Promise(ok=>server.close(ok));}};
}

function turnEvidence(session, reply) {
  const info=reply?.info, parts=reply?.parts??[];
  if(!info?.id||info.sessionID!==session||!info.parentID||!info.time?.completed||info.error)
    throw Error('源或目标模型请求未正常结束：'+String(info?.error?.name??info?.finish??'无回执'));
  return {sessionId:session,messageID:info.parentID,assistantId:info.id,model:info.modelID,provider:info.providerID,
    finish:info.finish,startedAt:info.time.created,endedAt:info.time.completed,tokens:info.tokens,
    text:parts.filter(p=>p.type==='text'&&!p.ignored).map(p=>p.text).join('\n')};
}

const timeout = (message,code) => Object.assign(Error(message),{name:'TimeoutError',code});

async function compact(context, item) {
  const {api,model,state,check,save,job}=context;
  const q=item.quality_checkpoint;
  if(!q||!Array.isArray(q.history)||Object.keys(q.expected??{}).length!==14||!q.query)throw Error('数据集缺少压缩历史、探针或14字段账本');
  const target=await api('/session',{title:'QA MOD-07',permission:[{permission:'*',pattern:'*',action:'deny'}]});
  state.sessionId=target.id;state.phase='seed';
  const fixture=job.inputs.find(f=>path.basename(f.path)==='long-output.md');if(!fixture)throw Error('没有暂存长输入素材');
  const sample=await readFile(fixture.path,'utf8');
  const seedParts=[...q.history,q.extraHistory].filter(Boolean);seedParts.splice(1,0,'【附加巡检输入】\n'+sample.slice(0,6400));
  const ids=[];
  for(const text of seedParts){
    const sent=await api(endpoint(target.id)+'/message',{model:{providerID:model.providerID,modelID:'qa-history'},tools:{'*':false},parts:[{type:'text',text}]});
    if(!sent?.info?.parentID||!sent.info.time?.completed||sent.info.error)throw Error('引擎未完成历史回执');
    ids.push(sent.info.parentID);
  }
  state.seed={messageIDs:ids,characters:seedParts.join('\n').length,fixtureExcerptChars:Math.min(6400,sample.length),inputSha256:sha(sample)};
  const baseline=await api(endpoint(target.id)+'/fork',{});
  if(!baseline?.id||baseline.id===target.id)throw Error('未能建立独立的压缩前对照分支');
  state.probeQuestion=q.query;state.phase='baseline';await save();state.before=await context.ask(baseline.id,q.query);
  state.beforeScore=scoreLedger(state.before.text,q.expected);
  await save();
  state.phase='summary';await save();
  await api(endpoint(target.id)+'/summarize',{...model,auto:false});
  const end=Date.now()+120000;
  let control,summary;
  do {
    const messages=await api(endpoint(target.id)+'/message');
    control=messages.find(m=>m.parts?.some(p=>p.type==='compaction'));
    summary=messages.find(m=>m.info.summary && m.info.parentID===control?.info.id && m.info.time?.completed);
    if(!summary)await sleep(400,undefined,{signal:context.signal});
  }while(!summary&&Date.now()<end);
  if(!summary)throw timeout('未在时限内取得同一会话的压缩摘要，续接轮未提交','MEMORY_SUMMARY_TIMEOUT');
  state.controlId=control.info.id;state.compactionPartId=control.parts.find(p=>p.type==='compaction').id;
  state.summary=turnEvidence(target.id,summary).text;state.summaryMessageId=summary.info.id;
  check('真实引擎生成压缩控制消息及同会话摘要子消息',true);
  state.phase='continuation';await save();state.after=await context.ask(target.id,q.query);
  state.afterScore=scoreLedger(state.after.text,q.expected);
  check('续接回答与原任务关联，实际模型请求使用了本次摘要',state.after.sessionId===state.sessionId &&
    selectTarget(state.requests,'continuation',state.after).at(0)?.containsSummary===true);
  for(const f of state.afterScore)check('压缩后账本 '+f.field,f.status==='correct',f.status);
}

function curateWithBun(context,input) {
  const {config,bun,signal,state,wire}=context;
  return new Promise((ok,fail)=>{
    const child=spawn(bun,[self,'--memory-worker'],{cwd:path.join(config.clientRoot,'apps/app'),windowsHide:true,
      env:{...process.env,HOME:input.privateHome,USERPROFILE:input.privateHome},stdio:['ignore','ignore','pipe','ipc'],serialization:'json'});
    let report,errout='';
    const abort=()=>{child.kill();};
    signal.addEventListener('abort',abort,{once:true});
    const done=()=>signal.removeEventListener('abort',abort);
    child.stderr.on('data',c=>{errout=(errout+c.toString()).slice(-1200);});
    child.once('error',e=>{done();fail(e);});
    child.once('exit',code=>{done();if(code===0&&report&&!report.error)ok(report);else fail(Error(report?.error??errout??'记忆适配进程异常退出'));});
    child.on('message',async m=>{
      if(m.type==='result'){report=m.result;return;}
      if(m.type!=='request')return;
      try {
        if(!/^\/session(?:[/?]|$)/.test(m.route))throw Error('意外的测试引擎接口');
        const data=await wire(m.method,m.route,m.body);
        if(m.method==='POST'&&m.route==='/session')state.childSessionId=data.id;
        if(child.connected)child.send({id:m.id,data});
      }catch(e){if(child.connected)child.send({id:m.id,error:e.message});}
    });
    child.send({type:'init',input});if(signal.aborted)abort();
  });
}

export function selectTarget(requests, phase, turn) {
  return requests.filter(r=>r.phase===phase && r.httpStatus===200 && r.targetQuestionIncluded===true &&
    (r.exactTargetQuestion||r.sessionHeader===turn.sessionId||r.ownMessageHeader===turn.messageID||r.userMessageHeader===turn.messageID) &&
    (!r.sessionHeader||r.sessionHeader===turn.sessionId) &&
    (!r.ownMessageHeader||r.ownMessageHeader===turn.messageID) &&
    (!r.userMessageHeader||r.userMessageHeader===turn.messageID));
}

async function memory(context,item) {
  const {api,state,model,job,check,signal,config}=context,manual=job.case_id==='MEM-03';
  const expected=item.expected.oracle.answer;
  const sourceText=manual?'这是一条临时状态检查，请只回复收到。':'长期测试偏好：周报签名使用'+expected+'。请回复收到。';
  state.signature=expected;
  const make=label=>api('/session',{title:'QA '+job.case_id+' '+label,permission:[{permission:'*',pattern:'*',action:'deny'}]});
  const source=await make('source'),target=await make('target');
  state.phase='setup-memory';state.memorySetup=await curateWithBun(context,{root:config.clientRoot,privateHome:context.privateHome,workspace:job.workspace,account:'qa-'+job.run_id,manual,expected,setup:true});
  state.phase='source';await context.save();state.source=await context.ask(source.id,sourceText);
  state.phase='curation';await context.save();
  const targetPrompt = item.input?.prompt ?? item.input?.prompts?.[0];
  if (typeof targetPrompt !== 'string' || !targetPrompt.trim()) throw Error('记忆专项缺少目标轮提示词');
  const report=await curateWithBun(context,{root:config.clientRoot,privateHome:context.privateHome,workspace:job.workspace,account:'qa-'+job.run_id,
    sourceId:source.id,sourceMessageId:state.source.messageID,targetId:target.id,model,manual,expected,prompt:targetPrompt});
  state.memory=report;check('源轮终态与独立目标会话',source.id!==target.id && !!state.source.messageID);
  check(manual?'关闭自动生成，未创建整理会话，手动记忆保持原版本':'整理器创建子会话并将本轮新偏好写入独立存储',
    manual?report.skip==='disabled'&&!state.childSessionId&&report.beforeRevision===report.afterRevision:
    !!state.childSessionId&&report.updated==='updated'&&report.beforeRevision!==report.afterRevision&&report.hasExpected);
  state.phase='target';state.probeQuestion=targetPrompt;await context.save();state.target=await context.ask(target.id,targetPrompt,report.system);
  const requests=selectTarget(state.requests,'target',state.target),first=requests[0];
  state.targetAudit={requestCount:requests.length,firstAttempt:first?.attempt??null,
    firstSignatureRoles:first?.signatureRoles??[],firstFullDocRoles:first?.fullDocRoles??[],
    laterAttemptsWithSignature:requests.slice(1).filter(r=>r.containsSignature).map(r=>({attempt:r.attempt,roles:r.signatureRoles})),
    storeReadsDuringSystemBuild:report.targetStoreReads};
  if(first)check('目标用户首个入模请求的系统上下文含测试签名',first.signatureRoles.includes('system'));
  else state.checks.push({label:'匹配目标首个入模请求',status:'unverified',detail:'没有同时匹配目标问题和已发布会话标识的请求'});
  check('目标新会话回答与测试记忆吻合',manual?state.target.text.includes(expected):state.target.text.trim()===expected);
  const bound=first?.fullDocRoles.includes('system') && report.targetStoreReads?.includes(report.afterRevision);
  state.targetInjectedRevision=bound?report.afterRevision:null;
  state.checks.push({label:'写回版本与目标读取可以关联',status:bound?'passed':'unverified',
    detail:bound?'目标发信时读取的文档指纹与首个模型请求内的完整正文均得到核验':'仅签名相同不足以确认读取指定版本'});
  signal.throwIfAborted();
}

export async function runSpecialMemory(job,row,{config,signal,save,product}) {
  const isLedger=job.case_id==='MOD-07';
  const scope=isLedger?'指定 checkout 的隔离引擎、真实桌面模型代理；手动触发压缩，同历史分支作前测':'指定 checkout 的记忆整理与发信组件、隔离账号存储、独立引擎及真实桌面模型代理（组件集成）';
  const detail='special-memory-evidence.json',state={phase:'setup',flowStatus:'running',qualityProbe:isLedger,requests:[],checks:[],scope};
  row.special={scope,checks:state.checks,artifacts:[detail],missing:[],outsideScope:[]};
  let writes=Promise.resolve();
  const snapshot=()=>{const record=structuredClone(state);writes=writes.then(()=>saveJson(path.join(job.folder,detail),record));return writes;};
  const persist=async()=>{await snapshot();await save();};
  const check=(label,ok,detail)=>state.checks.push({label,status:ok?'passed':'failed',...(detail?{detail}:{})});
  if(isLedger)state.method='真实小窗口引擎+本地低/高 usage 检查自动触发；独立会话显式触发用于14字段真实模型质量对照';
  const bun=resolveBun(config);
  let engine,observer,connection;
  try {
    signal.throwIfAborted();
    const item=await load(path.join(job.folder,'case.json'));
    engine=createEngineConnection(config.clientRoot);
    const proxy=await resolveModelProxy(config,signal,product);
    state.modelKind='live-desktop-proxy';state.model={provider:proxy.providerID,id:proxy.modelID};
    await persist();observer=await modelObserver(proxy,state,signal,snapshot);
    const model={providerID:proxy.providerID,modelID:proxy.modelID};
    const engineConfig=path.join(job.folder,'isolated-engine-config.json');
    // 个人记忆由客户端负责、项目记忆归引擎；客户端个人记忆与压缩专项统一关闭引擎侧 memory，避免 MEMORY.md 交叉干扰。
    await writeFile(engineConfig,JSON.stringify({model:model.providerID+'/'+model.modelID,small_model:model.providerID+'/'+model.modelID,
      snapshot:false,enabled_providers:[model.providerID],agent:{title:{disable:true},summary:{disable:true}},
      memory:{auto_extract:false,auto_recall:false,session_memory:false,session_memory_compact:false},
      compaction:{auto:false,prune:false,...(isLedger?{keep_tail:false}:{})},
      provider:{[model.providerID]:{npm:'@ai-sdk/openai-compatible',options:{baseURL:observer.url,apiKey:'proxy'},models:{[model.modelID]:{name:model.modelID,limit:{context:65000,output:8192}},'qa-history':{name:'qa-history',limit:{context:65000,output:2048}}}}}}));
    const profile=await engine.engineProfile({MW_EVAL_BUN:bun,MW_EVAL_ENGINE_CONFIG:engineConfig});
    connection=await engine.connect(profile,job,job.folder);
    state.identity=connection.identity;state.sandbox='目标 checkout 的独立引擎沿用评测连接器本地 UAT 沙箱启动配置，默认沙箱开启；模型请求经已运行的 prod 桌面代理';
    if(isLedger){state.phase='threshold'; await persist();state.threshold=await verifyAutoCompaction({engine,bun,job,signal});check('受控低用量未触发自动压缩',state.threshold.lowOk);check('受控超限用量触发自动压缩、产生摘要、续接消费摘要',state.threshold.highOk);await persist();}
    const privateHome=path.join(job.folder,'isolated-account');await mkdir(privateHome,{recursive:true});
    const wire=async(method,route,body)=>{
      const r=await connection.request(route,{method,body:body===undefined?undefined:JSON.stringify(body),signal});
      if(!r.ok)throw Error('引擎 '+method+' '+route+' HTTP '+r.status);
      const text=await r.text();return text.trim()?JSON.parse(text):null;
    };
    const api=(r,p)=>wire(p===undefined?'GET':'POST',r,p);
    const ask=async(id,text,system)=>{
      const route=endpoint(id)+'/message';
      const prior=new Set((await api(route)).map(m=>m.info.id));
      await api(route,{model,tools:{'*':false},parts:[{type:'text',text}],...(system?{system}:{})});
      const deadline=Date.now()+90000;
      let messages,root,reply;
      do {
        messages=await api(route);
        root=messages.find(m=>!prior.has(m.info.id)&&m.info.role==='user'&&m.info.sessionID===id&&
          m.parts.some(p=>p.type==='text'&&p.text===text));
        reply=root&&messages.findLast(m=>m.info.role==='assistant'&&m.info.sessionID===id&&m.info.parentID===root.info.id&&
          m.info.time?.completed&&!m.info.summary&&(m.info.error||(m.info.finish&&!['tool-calls','unknown'].includes(m.info.finish))));
        if(reply)break;
        await sleep(350,undefined,{signal});
      }while(Date.now()<deadline);
      if(!reply)throw timeout('未取得与本题确切用户文本、父消息和会话 ID 同时匹配的终态回复','MEMORY_TURN_TIMEOUT');
      const turn=turnEvidence(id,reply);
      turn.promptSha256=sha(text);turn.parentTextSha256=sha(root.parts.find(p=>p.type==='text'&&p.text===text).text);
      const tools=messages.filter(m=>m.info.role==='assistant'&&m.info.parentID===turn.messageID)
        .flatMap(m=>(m.parts??[]).filter(p=>p.type==='tool').map(p=>({name:p.tool,callId:p.callID,status:p.state?.status,owner_sessionId:id,owner_messageID:turn.messageID})));
      turn.tools=tools;
      row.turns.push({index:row.turns.length+1,phase:state.phase,prompt:text,status:'completed',
        sessionId:turn.sessionId,messageID:turn.messageID,assistantId:turn.assistantId,assistant_message_id:turn.assistantId,model:turn.model,provider:turn.provider,
        started_at:turn.startedAt,ended_at:turn.endedAt,elapsed_ms:turn.endedAt-turn.startedAt,reply:turn.text,
        tokens:turn.tokens,source:'isolated-engine',tools});
      await persist();return turn;
    };
    const context={api,wire,ask,check,state,config,job,connection,model,signal,bun,privateHome,save:persist};
    await (isLedger?compact:memory)(context,item);
    state.flowStatus='completed';
    if(state.requests.some(r=>!r.modelCallId||!r.traceparent))row.special.outsideScope.push('隔离引擎直连模型观察器，入站请求不含桌面 OTEL modelCallId/traceparent 头');

    if(!isLedger)row.special.outsideScope.push('真实源轮结果驱动调度器状态输入；未挂载完整 React 自动整理订阅，未验证桌面生产账号 UI 发信及产品原生 memoryRevision');
  }catch(e){
    state.error=cleanText(engine?.redact?.(String(e?.message??e))??e?.message??e).slice(0,900);
    const setupFailed=['setup','setup-memory'].includes(state.phase);
    state.flowStatus=signal.aborted ? (signal.reason?.name==='TimeoutError'?'timeout':'cancelled') :
      setupFailed||e.blocked?'blocked':e.name==='TimeoutError'?'timeout':'failed';
    state.checks.push({label:'取得完整专项终态',status:'unverified',detail:state.error});
    if(!connection)row.special.missing.push('隔离引擎或本机模型代理未就绪');
    signal.throwIfAborted();
    throw Object.assign(Error(state.error,{cause:e}),{name:e.name,code:e.code??(setupFailed?'MEMORY_SETUP_FAILED':undefined),
      blocked:state.flowStatus==='blocked'});
  }finally{
    const cleanup=await Promise.allSettled([
      Promise.resolve().then(()=>connection?.close()),
      Promise.resolve().then(()=>observer?.close()),
    ]);
    const cleanupErrors=cleanup.filter(result=>result.status==='rejected').map(result=>cleanText(result.reason?.message??result.reason));
    if(cleanupErrors.length){
      state.cleanupErrors=cleanupErrors;
      row.special.missing.push('隔离引擎或模型观察服务未确认清理完成');
    }
    await persist();
  }
}

async function worker(input) {
  const pkg='apps/app/src/react-app/domains/settings/mobilework/lib/';
  const store=await moduleAt(input.root,'apps/desktop/electron/mobilework/store.mjs');
  const mem=await moduleAt(input.root,pkg+'conversation-memory.ts');
  const {runIncrementalMemoryUpdate}=await moduleAt(input.root,pkg+'incremental-memory-run.ts');
  const {createMemoryAutogenScheduler}=await moduleAt(input.root,pkg+'memory-autogen-scheduler.ts');
  const {createMemoryAutogenAdmission}=await moduleAt(input.root,pkg+'memory-autogen-admission.ts');
  const {buildSendSystemPrompt}=await moduleAt(input.root,'apps/app/src/react-app/shell/session-route-draft.ts');
  store._setConfigDir(input.privateHome);
  if(path.relative(input.privateHome,store.accountDir(input.account))!==path.join('data',input.account))
    throw Error('隔离账号目录未生效');
  let captureTargetReads=false;const targetStoreReads=[];
  globalThis.window={__MOBILEWORK__:{invoke:async(action,{accountId,path:key,value,fallback})=>{
    if(accountId!==input.account||!['memory/conversation-memory','memory/generation-enabled'].includes(key))throw Error('超出独立测试账号的访问范围');
    if(action==='store:read'){
      const saved=await store.readScoped(accountId,key,fallback);
      if(captureTargetReads&&key==='memory/conversation-memory')targetStoreReads.push(sha(JSON.stringify(saved)));
      return {value:saved};
    }
    if(action==='store:write')return {ok:await store.writeScoped(accountId,key,value)};
    throw Error('未知测试存储操作');
  }}};
  if(input.setup){
    await mem.writeGenerationEnabled(input.account,!input.manual);
    if(input.manual)await mem.writeMemoryDoc(input.account,'周报签名是'+input.expected);
    return {enabled:await mem.readGenerationEnabled(input.account),initialRevision:sha(JSON.stringify(await mem.readMemoryDoc(input.account)))};
  }
  const result={skip:null,updated:null};
  const pending=new Map();let n=0;
  const receive=m=>{if(m.id&&pending.has(m.id)){const {ok,fail}=pending.get(m.id);pending.delete(m.id);if(m.error)fail(Error(m.error));else ok({data:m.data});}};
  process.on('message',receive);
  const call=(method,route,body)=>new Promise((ok,fail)=>{const id=++n;pending.set(id,{ok,fail});process.send({type:'request',id,method,route,body});});
  const sdk={session:{
    create:({directory,...body})=>call('POST','/session',body),
    get:({sessionID})=>call('GET',endpoint(sessionID)),
    update:({sessionID,directory,...body})=>call('PATCH',endpoint(sessionID),body),
    delete:({sessionID})=>call('DELETE',endpoint(sessionID)),
    messages:({sessionID})=>call('GET',endpoint(sessionID)+'/message'),
    status:()=>call('GET','/session/status'),
    promptAsync:({sessionID,directory,...body})=>call('POST',endpoint(sessionID)+'/prompt_async',body),
    abort:({sessionID})=>call('POST',endpoint(sessionID)+'/abort',{})
  }};
  const source=input.sourceId;
  const before=await mem.readMemoryDoc(input.account);
  result.beforeRevision=sha(JSON.stringify(before));
  const admitted=createMemoryAutogenAdmission({getRunGeneration:id=>id===source?input.sourceMessageId:null});
  const active={[source]:'responding'},idle={[source]:'idle'};
  admitted.observe(active,{});admitted.observe(idle,active);
  let finish,fail;
  const completed=new Promise((ok,bad)=>{finish=ok;fail=bad;});
  const scheduler=createMemoryAutogenScheduler({debounceMs:10000,getStatus:id=>idle[id],isExcluded:mem.isEphemeralSession,
    run:async id=>{
      try{
        if(!admitted.has(id))throw Error('自动整理没有受理本轮');
        if(!await mem.readGenerationEnabled(input.account)){result.skip='disabled';finish();return;}
        result.updated=await runIncrementalMemoryUpdate({
          loadCheckpoint:()=>mem.readSessionMemoryCheckpoint(sdk,id,input.workspace),
          loadBatch:c=>mem.fetchSessionMemoryBatch(sdk,id,input.workspace,c),
          generate:async batch=>{
            const r=await mem.generateConversationMemory({client:sdk,accountId:input.account,workspaceRoot:input.workspace,
              sourceSessionId:id,transcript:batch.transcript,model:batch.model});
            if(!r.ok)result.generationError=r.message??r.reason;
            return r;
          },
          saveCheckpoint:msg=>mem.writeSessionMemoryCheckpoint(sdk,id,input.workspace,msg)
        });
        finish();
      }catch(e){fail(e);}
    }});
  try {
    scheduler.handleStatuses(active,{});scheduler.handleStatuses(idle,active);await completed;
    const doc=await mem.readMemoryDoc(input.account);
    result.afterRevision=sha(JSON.stringify(doc));result.hasExpected=doc.content.includes(input.expected);
    result.document=doc;
    // Build the normal new-task system prompt with default preferences. No knowledge
    // base, custom instruction or copy of the just-written memory is supplied here.
    captureTargetReads=true;
    result.system=await buildSendSystemPrompt({client:null,hostInfo:null,sessionId:input.targetId,workspaceRoot:input.workspace,
      agentForSend:null,prefs:{agentTone:'concise',customInstruction:'',tradingConcurrencyCap:1},promptText:input.prompt});
    result.targetStoreReads=targetStoreReads;
    return result;
  }finally{scheduler.dispose();process.off('message',receive);}
}

if(process.argv[2]==='--memory-worker'&&process.send){
  process.once('message',async m=>{
    try { const result=await worker(m.input);process.send({type:'result',result}); }
    catch(e){process.send({type:'result',result:{error:String(e.message)}});}
    finally {process.disconnect();}
  });
}
