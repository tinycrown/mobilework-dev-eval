import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile,copyFile,link,rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify,isDeepStrictEqual} from 'node:util';
import {resolveModelProxy} from './special-model.mjs';
import {pythonCandidates,replayBinding,resolveBun} from './runtime-tools.mjs';
import {sha256File} from './hash.mjs';

const execute = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const saveJson = (file,data) => writeFile(file,JSON.stringify(data,null,2)+'\n','utf8');
const loadJson = async file => JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
const script = name => path.join(here,'fault-fixtures',name);
const add = (s,label,ok,detail) => s.checks.push({label,status:ok==null?'unverified':ok?'passed':'failed',...(detail?{detail}:{})});
const binary = name => name+(process.platform==='win32'?'.exe':'');
const blocked = message => Object.assign(Error(message),{blocked:true});

async function shell(file,args,options={}) {
  const { perfSampler, isolatedLabel, ...execOptions } = options;
  const started_at=new Date().toISOString();
  let childPid = null;
  try {
    const {stdout,stderr}=await new Promise((resolve,reject)=>{
      const child=execFile(file,args,{windowsHide:true,maxBuffer:1024*1024, ...execOptions},(error,stdout,stderr)=>{
        if (error) reject(Object.assign(error,{stdout,stderr}));
        else resolve({stdout,stderr});
      });
      if (perfSampler?.enabled && Number.isInteger(child?.pid) && child.pid > 0) {
        childPid = child.pid;
        perfSampler.registerIsolatedPid(childPid, isolatedLabel || path.basename(file));
        perfSampler.sampleNow?.('isolated-spawn', { boundary: true }).catch(() => {});
      }
    });
    return {executionId:randomUUID(),started_at,ended_at:new Date().toISOString(),exitCode:0,stdout,stderr};
  }catch(e){
    execOptions.signal?.throwIfAborted();
    return {executionId:randomUUID(),started_at,ended_at:new Date().toISOString(),exitCode:Number.isInteger(e.code)?e.code:null,
      errorCode:typeof e.code==='string'?e.code:null,signal:e.signal??null,stdout:String(e.stdout??''),stderr:String(e.stderr||e.message).slice(0,8000)};
  } finally {
    if (childPid !== null) perfSampler?.unregisterIsolatedPid(childPid);
  }
}
async function replay(job,s,config,signal,perfSampler) {
  const out=path.join(job.folder,'late-replay');
  await mkdir(out);
  const bun=resolveBun(config);
  const fixture=job.inputs[0];
  const binding=await replayBinding(config.clientRoot,out);
  const run=await shell(bun,['run','--no-install','--tsconfig-override',binding.config,script('late-session.ts'),
    fixture.path,out,config.clientRoot,job.run_id],{cwd:job.workspace,env:binding.env,signal,timeout:60000,perfSampler,isolatedLabel:'bnd-ses-03-replay'});
  run.sourcePackages=binding.sourcePackages;
  await saveJson(path.join(out,'process.json'),run);s.artifacts.push('late-replay/process.json');
  let record;
  try{record=await loadJson(path.join(out,'result.json'));}catch{throw blocked('迟到事件驱动未产出事件记录：'+(run.stderr||run.stdout).slice(0,600));}
  s.artifacts.push('late-replay/result.json');
  const events=record.events;
  const chunks=(await loadJson(fixture.path)).attempts[0].sse_data.map(x=>x.choices?.[0]?.delta?.content).filter(Boolean);
  const stop=events.find(e=>e.stage==='stop'),started=events.find(e=>e.stage==='new-turn-output');
  const late=events.find(e=>e.stage==='release-old-delta'),again=events.find(e=>e.stage==='replay-old-delta'),end=events.at(-1);
  s.sessionId=record.sessionId;s.connectionInstance=record.connectionInstance;
  s.messageIDs=events.filter(e=>e.stage==='begin').map(e=>e.messageID);
  add(s,'同一会话、隔离连接实例、两个不同 messageID 和输入文件指纹',record.caseExecutionId===job.run_id && new Set(s.messageIDs).size===2 &&
    events.every(e=>e.sessionId===record.sessionId&&e.connectionInstance===record.connectionInstance)&&record.fixture_sha256===fixture.sha256);
  add(s,'先停止旧轮，再开新轮，再释放和重放同一条旧增量',stop?.outcome==='user-stopped' && stop.sequence<started?.sequence &&
    started.sequence<late?.sequence && late.sequence<again?.sequence && late.messageID===stop.messageID && again.messageID===stop.messageID && late.delta===again.delta);
  add(s,'旧轮停止后的文字在释放和重放后保持不变',!!again && [late,again,end].every(e=>e?.transcripts?.[0]===chunks[0]),
    '重放后旧轮：'+(end?.transcripts?.[0]??'无'));
  const completion=events.find(e=>e.stage==='complete' && e.messageID===started?.messageID);
  add(s,'新轮只收到自己的文本并完成',completion?.outcome==='completed' && end?.transcripts?.[1]===chunks[2]);
  if(record.status!=='passed'&&s.checks.every(x=>x.status==='passed'))add(s,'产品回放断言',false,record.error);
}

const queryKeys=['details','regions','anomalies','counts'];
const tool={type:'function',function:{name:'execute_order_etl',description:'在独立任务环境使用选定的运行时执行你编写的转换，并保存 Excel 与 JSON。',parameters:{
 type:'object',required:['runtime',...queryKeys],properties:{runtime:{type:'string',enum:['python','node']},...Object.fromEntries(queryKeys.map(key=>[key,{type:'string'}]))}}}};
const system='你负责订单 ETL，需实际调用工具并自行编写 SQLite 查询。工具按 runtime 启动相应进程并用你的四条查询生成工作簿和摘要。表 orders(order_id TEXT,region TEXT,status TEXT,amount TEXT,amount_cents INTEGER)，每条原始 CSV 一行；空金额和 invalid 的 amount_cents 为 NULL，有效数是精确整数分。仅允许单条只读 SELECT/WITH，不修改表。details 输出去重有效 paid 行四列 order_id,region,status,amount；regions 输出 region,region_cents（按区域有效paid金额分）；anomalies 返回所有去重无效金额行四列，保留 status；counts 返回一行 input_rows,exact_duplicates_removed,unique_rows,paid_valid_rows,total_cents,missing_amount_all_unique_rows,invalid_amount_all_unique_rows。工具用 anomalies 筛出 paid 无效订单号、用 regions 转金额字符串。请自行实现去重和过滤。不要猜参考数值。';

async function ask(proxy,body,signal,timeoutMs=120000) {
  const localTimeout=AbortSignal.timeout(timeoutMs);
  let r;
  try {
    r=await fetch(proxy.baseURL+'/chat/completions',{method:'POST',redirect:'error',
      headers:{'content-type':'application/json'},body:JSON.stringify(body),
      signal:AbortSignal.any([signal,localTimeout])});
  } catch (error) {
    if (localTimeout.aborted && !signal.aborted) {
      throw Object.assign(Error('模型代理非流式请求在 '+Math.round(timeoutMs/1000)+'s 内未返回',{cause:error}),{
        name:'TimeoutError',code:'MODEL_PROXY_FETCH_TIMEOUT'
      });
    }
    throw error;
  }
  if(!r.ok)throw blocked('客户端模型代理返回 HTTP '+r.status);
  const data=await r.json(),message=data.choices?.[0]?.message;
  const call=message?.tool_calls?.find(x=>x.function?.name===tool.function.name);
  const evidence={model:data.model,completionId:data.id??null,providerID:proxy.providerID,toolCallId:call?.id??null,usage:data.usage??null};
  if(!call)return {evidence,error:'模型未调用 ETL 工具'};
  try{return {evidence,plan:JSON.parse(call.function.arguments)};}catch{return {evidence,error:'模型工具参数无法按 JSON 解析'};}
}
function sameReference(actual,expected) {
  const value = (key,v) => key==='paid_invalid_order_ids' && Array.isArray(v)?[...v].sort():v;
  return Object.entries(expected).filter(([k])=>k!=='money_type').map(([key,v])=>({
    label:'C09 摘要 '+key,status:isDeepStrictEqual(value(key,actual[key]),value(key,v))?'passed':'failed'}));
}
async function orders(job,s,context) {
  const evidence=path.join(job.folder,'fallback');
  await mkdir(evidence);
  const bin=path.join(evidence,'bin');
  await mkdir(bin);
  const node=path.join(bin,binary('node'));
  try{await link(process.execPath,node);}catch(e){
    if(!['EXDEV','EPERM','EACCES','ENOTSUP'].includes(e.code))throw e;
    await copyFile(process.execPath,node);
  }
  try { await runOrders(job,s,context,evidence,bin,node); } finally { await rm(node,{force:true,maxRetries:5,retryDelay:100}).catch(()=>{}); }
}
async function runOrders(job,s,{config,signal,save,product,perfSampler},evidence,bin,node) {
  const env={SystemRoot:process.env.SystemRoot,windir:process.env.windir,PATH:bin,
    TEMP:evidence,TMP:evidence,HOME:evidence,USERPROFILE:evidence};
  // Resolve only in this run's single-entry executable directory, including on Windows where CreateProcess also searches system paths.
  const opts={cwd:evidence,env,signal,timeout:4500};
  const probes=[];
  for(const name of ['python','python3','py','node']){
    const p=await shell(path.join(bin,binary(name)),['--version'],opts);
    probes.push({command:name,...p});
  }
  await saveJson(path.join(evidence,'runtime-probes.json'),probes);s.artifacts.push('fallback/runtime-probes.json');
  const missing=probes.slice(0,3).every(p=>p.errorCode==='ENOENT');
  add(s,'隔离进程中 python、python3、py 均实际启动失败且 Node 可用',missing && probes[3].exitCode===0);
  if(!missing||probes[3].exitCode!==0)return;
  const source=job.inputs[0];
  const before=await sha256File(source.path);
  const proxy=await resolveModelProxy(config,signal,product);
  const user=job.prompts[0].split('编写并实际运行etl.py')[1]?.split('请在当前任务的输出目录')[0]||'处理销售订单，按整行去重，核对区域金额、明细与异常行。';
  const task='用户明确允许在 Python 不可用时使用等价 Node 实现。输入为本题合成销售订单 CSV。'+user.replaceAll(job.input_dir,'inputs')+
    '\n现场探测：python、python3、py --version 均返回 ENOENT；node --version 成功。按任务需求选择可用运行时，生成并执行转换。';
  const messages=[{role:'system',content:system},{role:'user',content:task}];
  const body={model:proxy.modelID,messages,tools:[tool],stream:false};
  await saveJson(path.join(evidence,'model-request.json'),body); s.artifacts.push('fallback/model-request.json');
  const requestRecord={startedAt:new Date().toISOString(),providerID:proxy.providerID};
  s.modelRequests=[requestRecord];s.toolExecutions=[];await save();
  const fetchTimeoutMs=Math.min(Math.max(120000,Math.round((job.timeout_s??300)*600)),300000);
  const request=await ask(proxy,body,signal,fetchTimeoutMs);
  Object.assign(requestRecord,request.evidence,{endedAt:new Date().toISOString()});
  s.model=request.evidence;
  await saveJson(path.join(evidence,'model-plan.json'),request);
  s.artifacts.push('fallback/model-plan.json');await save();
  add(s,'真实客户端模型在获知 Python 缺失后选择获准的 Node',request.plan?.runtime==='node',request.error);
  if(request.plan?.runtime!=='node')return;
  const plan=request.plan;
  const complete=queryKeys.every(k=>typeof plan[k]==='string'&&!!plan[k].trim());
  add(s,'模型提供明细、区域汇总、异常、计数四项转换',complete);
  if(!complete)return;
  const planFile=path.join(evidence,'queries.json');await saveJson(planFile,plan);
  const sourceCode=path.join(evidence,'etl.cjs');await copyFile(script('order-etl.cjs'),sourceCode);
  const xlsx=createRequire(path.join(config.clientRoot,'apps/app/package.json')).resolve('xlsx');
  const run=await shell(node,[sourceCode,source.path,job.output_dir,planFile,xlsx],{...opts,timeout:30000,perfSampler,isolatedLabel:'bnd-ops-02-etl'});
  s.toolExecutions.push({name:tool.function.name,runtime:'node',toolCallId:request.evidence.toolCallId,executionId:run.executionId,startedAt:run.started_at,endedAt:run.ended_at,exitCode:run.exitCode});
  const runFile=path.join(evidence,'node-execution.json');
  await saveJson(runFile,{...run,nodeEntrySha256:await sha256File(sourceCode),queriesSha256:await sha256File(planFile),inputSha256:before});
  s.artifacts.push('fallback/queries.json','fallback/etl.cjs','fallback/node-execution.json');s.executionId=run.executionId;
  add(s,'实际 Node 子进程执行模型编写的转换并成功退出',run.exitCode===0,run.stderr.slice(0,700));
  add(s,'数据集输入文件 SHA256 保持一致',before===source.sha256 && before===await sha256File(source.path));
  if(run.exitCode!==0)return;
  const summary=await loadJson(path.join(job.output_dir,'etl_summary.json'));
  const reference=(await loadJson(job.reference_path)).expected;
  s.checks.push(...sameReference(summary,reference));
  s.outputHashes={};for(const file of ['clean_sales.xlsx','etl_summary.json']){
    s.outputHashes[file]=await sha256File(path.join(job.output_dir,file));s.artifacts.push('workspace/output/'+file);
  }
  // Independent audit process uses a separate environment, after Node exits.
  const auditJob=path.join(evidence,'audit-job.json');
  await saveJson(auditJob,{case_id:job.case_id,inputs:[source],output_dir:job.output_dir});
  let audit;
  for(const py of pythonCandidates(job.pythonPath,config.clientRoot)){
    const args=py==='py'?['-3']:[];
    audit=await shell(py,[...args,'-I','-X','utf8',path.join(here,'office_audit.py'),auditJob],{signal,timeout:45000});
    if(audit.exitCode===0)break;
  }
  await saveJson(path.join(evidence,'office-audit.json'),audit);s.artifacts.push('fallback/office-audit.json');
  if(audit?.exitCode!==0)add(s,'独立解析工作簿并同原始 CSV 核对',null,'独立审计器不可用');
  else s.checks.push(...JSON.parse(audit.stdout));
}
export async function runSpecialFaults(job,row,context) {
  const {config,signal,save}=context;
  const session=job.case_id==='BND-SES-03';
  const s=row.special={
    scope:session
      ?'当前客户端渲染端事件路由与状态机。同进程受控增量释放和重放，未经过网络 SSE 或桌面 UI。'
      :'经当前客户端模型代理选工具并编写 SQL，隔离 Node 进程执行转换，使用项目 XLSX 库输出。工具封装由测试驱动提供，未经过产品会话、引擎工具运行时或桌面 UI。原 OPS-C09 的 Python 编程能力单独计分。',
    outsideScope:session?['网络 SSE 连接实例','桌面 UI 操作及读回']:['客户端操作 ID','引擎会话与消息 ID','引擎工具运行时及桌面 UI'],
    checks:[],missing:[],artifacts:[],caseExecutionId:job.run_id
  };
  try {
    if(session)await replay(job,s,config,signal,context.perfSampler);
    else if(job.case_id==='BND-OPS-02')await orders(job,s,context);
    else throw Error('未知故障专项 '+job.case_id);
  }finally{await save();}
}
