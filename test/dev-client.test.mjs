import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runCampaign} from '../src/campaign.mjs';
import {observeEngine} from '../src/dev-observation.mjs';

const binary=process.env.MOBILEWORK_EVAL_TEST_ELECTRON;
test('an in-flight engine error and long tool result survive in the scoped redacted receipt',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'dev-eval-engine-receipt-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const turn={index:1,sessionId:'ses_fixture',messageID:'usr_one'};
  const full='x'.repeat(34000)+'_final_marker';
  const messages=[
    {info:{role:'assistant',id:'unrelated',parentID:'another_user'},parts:[{type:'text',text:'unrelated turn contents'}]},
    {info:{role:'assistant',id:'asst_one',parentID:'usr_one',error:{name:'mock-error'}},
      parts:[{type:'reasoning',text:'reasoning to omit'},{type:'tool',tool:'example',callID:'call_one',state:{
        status:'error',input:{authorization:'test-secret'},output:full,error:'controlled failure'}}]}
  ];
  let saved=0;
  await observeEngine(messages,turn,async()=>{saved++;},dir);
  await observeEngine(messages,turn,async()=>{saved++;},dir);
  assert.equal(saved,1);assert.equal(turn.tools[0].error,'controlled failure');assert.equal(turn.engine_error.name,'mock-error');
  assert.equal(turn.tools[0].output_truncated,true);
  const receipt=await readFile(path.join(dir,turn.engine_receipt),'utf8');
  assert.match(receipt,/_final_marker/);assert.doesNotMatch(receipt,/unrelated turn contents|reasoning to omit|test-secret/);
});
const fixtureHtml = `<!doctype html><meta charset=utf-8><title>MobileWork test fixture</title>
<div data-testid="workspace-section-header">Synthetic workspace</div>
<div contenteditable="true" data-lexical-editor="true" id="prompt"></div>
<button aria-label="权限">完全访问权限</button><button aria-label="运行任务">Send</button>
<div data-session-messages id="messages"></div>
<script>
const editor=document.querySelector('#prompt');let index=0;
window.__MOBILEWORK_ELECTRON__={invokeDesktop:async name=> name==='appBuildInfo'
  ? {version:'fixture',openworkDevMode:true}
  : {running:true,baseUrl:location.origin,ownerToken:'fixture-local',lease:{registryEpoch:'test:1',workspaces:[{id:'ws_test'}]}}};
document.querySelector('[aria-label=运行任务]').onclick=async()=>{
 const prompt=editor.innerText.trim(), n=++index, sid='ses_fixture';
 const root='#/workspace/ws_test/session';
 if(!location.hash.startsWith(root))throw Error('Wrong workspace');
 const msg=document.createElement('div');msg.dataset.messageRole='user';msg.dataset.messageId='usr_'+n;
 msg.innerText=prompt;messages.appendChild(msg);editor.innerText='';
 location.hash=root+'/'+sid;
 const response=await fetch('/workspace/ws_test/mobilecoder/session/'+sid+'/prompt_async',{
   method:'POST',headers:{'x-mw-operation-id':'op_'+n},body:JSON.stringify({messageID:'usr_'+n,prompt})});
 const answer=await response.json();
 const view=document.createElement('div');view.dataset.messageRole='assistant';view.dataset.messageId='asst_'+n;
 const text=document.createElement('div');text.className='markdown-content prose';text.innerText=answer.text;
 view.appendChild(text);messages.appendChild(view);
};
</script>`;

test('existing hidden Electron target: register a test workspace, send two UI turns, join tool/network/visible evidence and detach', {
  skip: !binary && 'Set MOBILEWORK_EVAL_TEST_ELECTRON to an installed Electron executable',timeout:40000
}, async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mobilework-dev-eval-test-'));
  const sessions=[],workspaces=[],calls=[];
  let quit=false;
  const api=createServer(async(req,res)=>{
    const route=new URL(req.url,'http://localhost').pathname;
    if(route==='/fixture-lifecycle'){res.end(quit?'quit':'alive');return;}
    const body=[];for await(const x of req)body.push(x);
    const data=body.length?JSON.parse(Buffer.concat(body)):null;
    res.setHeader('Content-Type','application/json');
    if(route==='/'){res.setHeader('Content-Type','text/html;charset=utf-8');res.end(fixtureHtml);return;}
    if(route==='/workspaces'){assert.equal(req.headers.authorization,'Bearer fixture-local');res.end(JSON.stringify({items:workspaces,registryEpoch:'test:2'}));return;}
    if(route==='/workspaces/local'){
      workspaces.push({id:'ws_test',path:data.folderPath,workspaceType:'local'});res.end('{}');return;
    }
    if(route.endsWith('/prompt_async')){
      calls.push(data);
      const n=calls.length, text=n===1?'收到':'BOX-281';
      sessions.push({info:{role:'user',id:data.messageID,sessionID:'ses_fixture'},parts:[{type:'text',text:data.prompt}]},
        {info:{role:'assistant',id:'asst_'+n,parentID:data.messageID,sessionID:'ses_fixture',finish:'stop',modelID:'fixture',
          tokens:{input:10,output:3},time:{completed:Date.now()}},
        parts:[{type:'tool',tool:'read',id:'part_'+n,callID:'call_'+n,state:{status:'completed',input:{filePath:'fixture.txt'},output:'scoped fixture output'}},
          {type:'reasoning',text:'excluded-private-part'},{type:'text',text}]});
      res.end(JSON.stringify({text}));return;
    }
    if(route.endsWith('/message')){res.end(JSON.stringify(sessions));return;}
    res.writeHead(404);res.end('{}');
  });
  api.listen(0,'127.0.0.1');await once(api,'listening');
  const portProbe=createServer().listen(0,'127.0.0.1');await once(portProbe,'listening');
  const debugPort=portProbe.address().port;await new Promise(done=>portProbe.close(done));
  const origin='http://127.0.0.1:'+api.address().port;
  const fixturePath=path.join(root,'fixture.cjs');
  await writeFile(fixturePath, "const {app,BrowserWindow}=require('electron'); let win;app.whenReady().then(()=>{win=new BrowserWindow({show:false});win.loadURL("+JSON.stringify(origin)+");setInterval(async()=>{try{if(await (await fetch("+JSON.stringify(origin+'/fixture-lifecycle')+")).text()==='quit')app.quit();}catch{app.quit();}},300);setTimeout(()=>app.quit(),35000);});");
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const proc=spawn(binary,['--remote-debugging-port='+debugPort,'--user-data-dir='+path.join(root,'profile'),fixturePath],{env,windowsHide:true,stdio:['pipe','ignore',process.env.MW_FIXTURE_DEBUG?'inherit':'ignore']});
  const exited=once(proc,'exit');if(process.env.MW_FIXTURE_DEBUG)exited.then(r=>console.log('fixture exit',r));
  t.after(async()=>{
    quit=true;
    if(proc.exitCode===null){const timeout=setTimeout(()=>proc.kill(),3000);try{await exited;}finally{clearTimeout(timeout);}}
    api.closeAllConnections();await new Promise(done=>api.close(done));if(!process.env.MW_FIXTURE_DEBUG)await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  });
  const source=path.join(root,'dataset');await mkdir(source);
  const c={case_id:'SES-02',title:'Synthetic two-turn fixture',source:'mobilework-v1.1',group:'mobilework-basic-15',driver:'conversation',
    asset_root:'mobilework/',input:{files:[],prompt:'测试柜编号是什么？只回编号。'},expected:{oracle:{answer:'BOX-281'}}};
  await writeFile(path.join(source,'catalog.jsonl'),JSON.stringify(c)+'\n');
  const keep=process.env.MW_DEV_EVAL_KEEP_DEMO==='1';
  const outputDir=keep?fileURLToPath(new URL('../runs/demo-synthetic-electron',import.meta.url)):path.join(root,'out');
  const config={cdpUrl:'http://127.0.0.1:'+debugPort,connectTimeoutMs:10000,loginTimeoutMs:3000,
    clientRoot:root,outputDir,datasetRoot:source,caseIds:['SES-02'],logFiles:[]};
  const logs=[];
  const result=await runCampaign(config,{signal:AbortSignal.timeout(19000),log:text=>{logs.push(text);if(process.env.MW_FIXTURE_DEBUG)console.log(text);}});
  const row=JSON.parse(await readFile(path.join(result.dir,'cases/SES-02/result.json'),'utf8'));
  assert.equal(row.status,'completed',JSON.stringify({logs,reason:row.reason,target:result.state.target}));
  assert.equal(result.state.target.build.version,'fixture');
  assert.equal(calls.length,2);
  assert.equal(row.turns[1].visible_text,'BOX-281');
  assert.equal(row.turns[1].operationId,'op_2');
  assert.equal(row.turns[1].tools[0].owner_messageID,'usr_2');
  assert.equal(row.turns[1].tools[0].input.filePath,'fixture.txt');
  assert.equal(row.turns[1].tools[0].output,'scoped fixture output');
  const receipt=await readFile(path.join(result.dir,'cases/SES-02',row.turns[1].engine_receipt),'utf8');
  assert.match(receipt,/scoped fixture output/);
  assert.doesNotMatch(receipt,/excluded-private-part|usr_1|asst_1/);
  assert.equal(workspaces[0].path,row.workspace);
  assert.ok(!JSON.stringify(row).includes('fixture-local'));
  const events=await readFile(path.join(result.dir,'events.ndjson'),'utf8');
  assert.match(events,/op_2/);assert.doesNotMatch(events,/fixture-local/);
  assert.match(await readFile(path.join(result.dir,'报告.md'),'utf8'),/SES-02/);
  if(keep){
    const note='采集演示：专用隐藏 Electron 测试窗口与受控本地模型回执。此记录用于验证自动化项目，不计入 MobileWork 产品成绩。';
    for(const rel of ['run.json','cases/SES-02/result.json']){
      const f=path.join(result.dir,rel),data=JSON.parse(await readFile(f,'utf8'));
      await writeFile(f,JSON.stringify({scope:'synthetic-electron-demo',description:note,...data},null,2)+'\n');
    }
    const f=path.join(result.dir,'报告.md');
    await writeFile(f,'> '+note+'\n\n'+await readFile(f,'utf8'));
    console.log('保留采集演示 '+result.dir);
  }
});
