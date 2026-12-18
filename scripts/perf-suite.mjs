// A separate scheduler: never make a business campaign implicitly spend 20
// model calls or unpack a set of archives. No retries of client actions here.
import {parseArgs} from 'node:util';
import {access,copyFile,mkdir,mkdtemp,readFile,readdir,realpath,stat} from 'node:fs/promises';
import {spawn,spawnSync} from 'node:child_process';
import path from 'node:path';
import {loadConfig,projectRoot} from '../src/config.mjs';
import {lockClient} from '../src/lock.mjs';
import {pythonCandidates} from '../src/runtime-tools.mjs';
import {atomicWrite,saveJson,errorDetail} from '../src/storage.mjs';
import {appendPerfHistory} from '../src/perf-compare.mjs';
import {compareDiagnostics} from '../src/perf-diagnostics.mjs';
import {tiers,suitePlan,bootResults,sendResults,suiteMarkdown} from '../src/perf-suite.mjs';

const json=async(...p)=>JSON.parse((await readFile(path.join(...p),'utf8')).replace(/^\uFEFF/,''));
const script=name=>path.join(projectRoot,'scripts',name);
const need=(x,name)=>{if(!x)throw Error('缺少 '+name);return path.resolve(x)};
const num=(x,d)=>x===undefined?d:Number(x);

async function run(){
  const {values:v}=parseArgs({args:process.argv.slice(3),options:Object.fromEntries([
    ...['help','plan','fail-on-regression'].map(k=>[k,{type:'boolean'}]),
    ...['config','client-root','qa-dir','resources','output','from','compare','repeats','boot-rounds'].map(k=>[k,{type:'string'}])
  ])});
  if(v.help){
    console.log('npm run perf:send|perf:boot|perf:all -- [--plan] [--qa-dir <专用QA目录>] [--resources <资源包目录>] [--from <四专项原始目录>] [--compare <基线目录或run.json>] [--repeats 1..5] [--boot-rounds 1..10] [--output <父目录>] [--fail-on-regression]');
    return;
  }
  const plan=suitePlan(process.argv[2],num(v.repeats,5),num(v['boot-rounds'],3));
  if(v['fail-on-regression']&&!v.compare)throw Error('--fail-on-regression 需要 --compare');
  const cfg=await loadConfig(v.config,v['client-root']?{clientRoot:path.resolve(v['client-root'])}:{});
  const out=path.resolve(v.output??cfg.outputDir);
  const replay=v.from!==undefined;
  // PowerShell can swallow npm's "--" separator. Always require explicit
  // live inputs, never default to a previously used QA profile or environment.
  const qa=v['qa-dir'];
  const resources=v.resources;
  if(replay&&(v.resources||v['qa-dir']))throw Error('离线回放不接受实机目录参数');
  if(v.plan||process.argv.length===3){
    console.log(plan.selected.join(' → '),replay?'离线回放':'实机计划','· 仅预览，不启动测试');
    if(plan.send)console.log('首发',tiers.join('/'),'每档',plan.repeat,'轮，真实请求',replay?0:plan.requests,'次，路径对照 18 轮。');
    if(plan.boot)console.log('并发 1～4 各',plan.rounds,'轮冷解压与热复用，另含失效标记及文件对照。');
    if(!replay&&plan.send&&!qa)console.log('待提供 --qa-dir，请使用全新已登录的专用 QA 窗口。');
    if(!replay&&plan.boot&&!resources)console.log('待提供 --resources，需包含两组正式组件压缩包。');
    console.log('PowerShell 传参请使用 npm.cmd run perf:'+plan.scope+' -- <参数>。');
    return;
  }
  if(!replay&&process.platform!=='win32')throw Error('Windows 路径及组件专项需要 Windows，其他平台可使用 --from 回放');
  let baseline;
  if(v.compare!==undefined){
    const loc=need(v.compare,'--compare');
    baseline=await json((await stat(loc)).isDirectory()?path.join(loc,'run.json'):loc);
    if(!baseline?.runId||!baseline?.suitePlan||!Array.isArray(baseline.diagnostics?.groups))throw Error('请使用性能专项生成的基线 run.json');
  }

  await mkdir(out,{recursive:true});
  const dir=await mkdtemp(path.join(out,'perf-'+plan.scope+'-'+new Date().toISOString().replace(/[:.]/g,'-')+'-'));
  const run={runId:path.basename(dir),mode:replay?'replay':'performance',platform:replay?'win32-source':process.platform+'-'+process.arch,
    suitePlan:plan,started_at:Date.now(),selected:plan.selected,status:'running',steps:[],evidence:{},
    cases:plan.selected.map(case_id=>({case_id,status:'pending'})),diagnostics:{groups:[]},environment:{}};
  const save=async()=>{
    await saveJson(path.join(dir,'run.json'),run);
    await atomicWrite(path.join(dir,'报告.md'),suiteMarkdown(run));
  };
  const link=(name,file)=>{run.evidence[name]=path.relative(dir,file)};
  const accept=async result=>{
    run.diagnostics.groups.push(...result.groups);
    for(const item of result.cases)Object.assign(run.cases.find(c=>c.case_id===item.case_id),item,{status:'completed'});
    await save();
  };
  let release,active,interrupted=false;
  const stop=()=>{interrupted=true;active?.kill()};
  async function invoke(name,...args){
    if(interrupted)throw Error('已停止，不再发送新请求');
    const step={name,started_at:Date.now(),status:'running'};
    run.steps.push(step);
    console.log('执行',name,name==='send-matrix.mjs'||name==='network-ladder.mjs'?args[1]+' '+(args[2]??''):'');
    await save();
    if(interrupted)throw Error('已停止');
    const python=name.endsWith('.py');
    const bin=python?args.shift():process.execPath;
    const flags=name==='send-matrix.mjs'?['--max-old-space-size=6144']:[];
    try{
      const exit=await new Promise((ok,fail)=>{
        active=spawn(bin,[...flags,script(name),...args.map(String)],{cwd:projectRoot,stdio:'inherit',windowsHide:true});
        active.once('error',fail);
        active.once('close',ok);
      });
      if(exit!==0||interrupted)throw Error(name+' 未完成，退出码 '+exit+'。停止后续步骤，保留原会话及证据。');
      step.status='completed';
    }finally{
      active=undefined;
      if(step.status==='running')step.status='failed';
      step.ended_at=Date.now();
    }
  }
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
    console.log('专项记录',dir);
    await save();
    const root=replay?await realpath(need(v.from,'--from')):dir;
    const client=(!replay)?await realpath(cfg.clientRoot):null;
    let src,python,sendDir,profile;
    // Check both sets of prerequisites before any registration or model call.
    if(!replay){
      const commit=spawnSync('git',['-C',client,'rev-parse','HEAD'],{encoding:'utf8',windowsHide:true,timeout:5000});
      run.product={commit:commit.status===0?commit.stdout.trim():null,version:(await json(client,'constants.json')).productVersion};
      if(plan.boot){
        src=await realpath(need(resources,'--resources'));
        for(const archive of ['resource-archives/presets','resource-archives/mobilecoder-plugin-seed','sidecar-archives/python','sidecar-archives/node'])
          await access(path.join(src,archive+'.7z'));
        await access(path.join(client,'apps/desktop/resources/7z/7zr.exe'));
        python=pythonCandidates(cfg.pythonPath,client).find(exe=>spawnSync(exe,['-c','import psutil'],{windowsHide:true,timeout:5000,stdio:'ignore'}).status===0);
        if(!python)throw Error('没有可导入 psutil 的 Python 运行环境');
      }
    }
    if(plan.send){
      sendDir=replay?path.join(root,'send'):await realpath(need(qa,'--qa-dir'));
      profile=await json(sendDir,'instance.json');
      run.environment.mode=profile.mode;
      run.target={rendererBundle:profile.rendererBundle};
      if(replay)run.product={commit:profile.commit};
      else{
        const runtime=await json(sendDir,'runtime.json');
        if(path.relative(client,await realpath(profile.clientRoot))||path.relative(client,await realpath(runtime.clientRoot))||
           runtime.cdpUrl!==profile.cdpUrl||!profile.commit||profile.commit!==run.product.commit)throw Error('QA 窗口与当前客户端工作树或端口不一致');
        if((await readdir(sendDir)).some(x=>/^(n\d+-r\d+|engine\.json|evidence\.json|history|target-\d+)$/.test(x)))
          throw Error('QA 目录已跑过，拒绝覆盖或重发。可按复跑文档核对原轮。');
        await access(path.join(client,'vendor/mobile-coder-runtime/serve.ts'));
        await access(path.join(sendDir,'server-timing.ndjson'));
        release=await lockClient(profile.cdpUrl);
        link('QA 原始记录',path.join(sendDir,'instance.json'));
        for(const n of tiers){
          await invoke('network-ladder.mjs',sendDir,'seed',n);
          await invoke('send-matrix.mjs',sendDir,n,plan.repeat);
        }
        await invoke('send-report.mjs',sendDir);
        await invoke('send-engine-evidence.mjs',sendDir);
        await release();release=null;
        const snapshot=path.join(dir,'send');
        await mkdir(snapshot);
        await saveJson(path.join(snapshot,'instance.json'),{mode:profile.mode,rendererBundle:profile.rendererBundle,commit:profile.commit});
        for(const f of ['evidence.json','engine.json'])await copyFile(path.join(sendDir,f),path.join(snapshot,f));
        sendDir=snapshot;
        await invoke('send-directory-ab.mjs',client,path.join(dir,'path-ab'));
        await invoke('send-directory-evidence.mjs',path.join(dir,'path-ab'));
      }
      const paths=path.join(root,'path-ab','instances.json');
      const result=sendResults(await json(sendDir,'evidence.json'),await json(sendDir,'engine.json'),await json(paths),plan.repeat);
      link('首发网络与线程证据',path.join(sendDir,'evidence.json'));
      link('Coder 实例记录',path.join(sendDir,'engine.json'));
      link('路径对照',paths);
      await accept(result);
    }
    if(plan.boot){
      if(!replay){
        await invoke('boot-observe.py',python,client,src,path.join(dir,'boot01'),plan.rounds);
        await invoke('startup-extract-perf.mjs',client,src,path.join(dir,'marker'),plan.rounds,'--invalidate-python');
        await invoke('boot-files.mjs',client,src,path.join(dir,'boot02'));
        await invoke('boot-report.mjs',dir);
      }
      const boot=await json(root,'boot-summary.json');
      const result=bootResults(boot,plan.rounds);
      run.environment.archives=boot.archiveFiles.map(a=>a.name+'-'+a.sha256).sort();
      link('解压组件及文件对照',path.join(root,'boot-summary.json'));
      await accept(result);
    }
    run.status='completed';
    if(baseline){
      const reasons=[];
      if(baseline.status!=='completed')reasons.push('基线未完成');
      if(baseline.platform!==run.platform||baseline.mode!==run.mode)reasons.push('平台或采集方式');
      if(JSON.stringify(baseline.suitePlan)!==JSON.stringify(plan))reasons.push('测试范围或轮数');
      if(JSON.stringify(baseline.environment)!==JSON.stringify(run.environment))reasons.push('环境或资源包');
      run.diagnostics.comparison={baselineRunId:baseline.runId,...compareDiagnostics(run.diagnostics,baseline.diagnostics,{reasons})};
    }
  }catch(e){
    run.error=errorDetail(e);
    run.status=interrupted?'cancelled':'failed';
    for(const c of run.cases)if(c.status==='pending')c.status='incomplete';
    console.error(run.error.message);
    process.exitCode=2;
  }finally{
    process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
    await release?.();
    run.ended_at=Date.now();
    await save();
    if(!replay&&run.steps.length&&!(await appendPerfHistory(out,run)))console.warn('性能台账未写入，原始报告已保留。');
    console.log('专项报告',path.join(dir,'报告.md'));
  }
  for(const a of run.diagnostics.comparison?.alerts??[])console.warn('退化告警',a);
  if(v['fail-on-regression']&&run.status==='completed'){
    const cmp=run.diagnostics.comparison;
    if(cmp.reasons.length||!cmp.deltas.some(d=>!d.reason))process.exitCode=2;
    else if(cmp.alerts.length)process.exitCode=3;
  }
}
run().catch(e=>{console.error(e.message);process.exitCode=1});
