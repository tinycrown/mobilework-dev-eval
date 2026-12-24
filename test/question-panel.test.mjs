import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {driveQuestionPanel} from '../src/question-panel.mjs';
import {questionSurface} from '../src/question-timeout.mjs';
import {loadConfig} from '../src/config.mjs';
import {fixtureZhLocale} from '../src/step-fixture.mjs';

const route='#/workspace/ws_qa/session/ses_qa';
const options=[{label:'甲',description:'测试选项'},{label:'乙',description:''}];
const first={header:'QA',question:'第一题',multiple:false,options};
const second={header:'QA',question:'第二题',multiple:true,options};
const input={route,index:0,total:1,question:first,action:'select'};
const drive='('+driveQuestionPanel.toString()+')';

test('question panel rejects unsafe inputs before inspecting the DOM in a fresh renderer',()=>{
  const check=(args,status)=>assert.equal(runInNewContext(drive+'(args)',{
    args:{...input,...args},location:{hash:route+'?tab=qa'}
  }).status,status);
  check({route:route+'2'},'route-mismatch');
  check({index:1},'page-mismatch');
  check({action:'send'},'invalid-action');
  check({action:'reject'},'invalid-action');
  check({question:{...first,question:''}},'question-mismatch');
  check({question:{...first,options:[]}},'options-mismatch');
  check({question:{...first,options:[options[0],options[0]]}},'options-mismatch');
});

// Runs in the isolated renderer. Unexpected clicks, including the stop/close
// controls, fail the negative probes even when the returned status is correct.
async function exercise(drive,input,second,stop){
  const tick=()=>new Promise(resolve=>setTimeout(resolve,25));
  location.hash=input.route+'?tab=qa';
  const first=input.question;
  localStorage.setItem('openwork.react.activeWorkspace','ws_qa');
  const transcript=document.createElement('div');
  transcript.dataset.sessionMessages='true';
  transcript.innerHTML='<span data-message-role="user" data-message-id="msg_qa">QA</span>';
  document.body.append(transcript);
  const cleanup=questions=>stop(input.route,'ws_qa','msg_qa',questions.map(q=>({
    question:q.question,options:q.options.map(o=>o.label)
  })));
  let clicks=0;
  document.addEventListener('click',()=>clicks++,true);
  const mount=async(questions,busy=false)=>{
    window.mount(questions,busy);
    await tick();
  };
  const check=async(args,status)=>{
    const before=clicks;
    const result=drive({...input,...args});
    if(result.status!==status || clicks!==before+Number(status==='clicked') ||
      (status==='clicked' && !Number.isFinite(result.clicked_at))){
      throw Error(JSON.stringify({expected:status,result,args,clicks,before}));
    }
    await tick();
  };
  const panel=()=>document.querySelector('div[class*="--mw-question-panel-border"]');
  const select={index:1,total:2,question:second};
  const send={...select,action:'send'};
  await mount([first,second]);
  await check({},'page-mismatch');
  await check(select,'page-mismatch');
  await check({total:2,question:second},'question-mismatch');
  await check({total:2,question:{...first,options:first.options.toReversed()}},'options-mismatch');
  await check({total:2,question:{...first,multiple:true}},'options-mismatch');
  await check({total:2},'clicked');
  if(cleanup([first,second])!=='unverified')throw Error('Never stop a partially answered questionnaire');
  await check(send,'not-ready');
  await check(select,'clicked');
  await check(select,'user-input');
  await check(send,'clicked');
  const multi=window.replies.slice();
  await mount([first],true);
  await check({},'not-ready');
  await mount([first]);
  for(const name of ['data-permission-request-id','data-sandbox-approval-id']){
    const other=document.createElement('div');
    other.setAttribute(name,'qa');
    other.textContent='other pending';
    document.body.append(other);
    await check({},'blocked');
    other.remove();
  }
  const duplicate=panel().cloneNode(true);
  document.body.append(duplicate);
  await check({},'ambiguous');
  duplicate.hidden=true;
  panel().querySelector('input').value='自填内容';
  if(cleanup([first])!=='user-input')throw Error('Never stop with user input');
  await check({},'user-input');
  panel().querySelector('input').value='';
  await check({owner:{workspaceId:'ws_other',userId:'msg_qa'}},'route-mismatch');
  await check({owner:{workspaceId:'ws_qa',userId:'msg_other'}},'route-mismatch');
  await check({owner:{workspaceId:'ws_qa',userId:'msg_qa'}},'clicked');
  const single=window.replies.slice();
  await mount([second]);
  const buttons=[...panel().querySelectorAll('button')].filter(b=>b.querySelector(':scope > span:nth-child(2)'));
  buttons[1].click();
  await tick();
  await check({question:second},'user-input');
  await check({question:second,action:'send'},'user-input');
  buttons[0].click();
  await tick();
  await check({question:second,action:'send'},'user-input');
  const unexpected=window.replies.slice();
  await mount([first,second]);
  if(cleanup([first,second])!=='requested')throw Error('Expected an owned empty panel to be stopped');
  return {single,multi,unexpected,stops:window.replies};
}

const binary=process.env.MOBILEWORK_EVAL_TEST_ELECTRON;
test('hidden Electron renders the installed QuestionPanel and dispatches only exact QA choices',{
  skip:!binary && 'Set MOBILEWORK_EVAL_TEST_ELECTRON to the installed Electron executable',timeout:40000
},async t=>{
  const config=await loadConfig();
  const app=path.resolve(process.env.MOBILEWORK_EVAL_TEST_CLIENT_ROOT || config.clientRoot,'apps','app');
  const require=createRequire(path.join(app,'package.json'));
  const esbuild=require(require.resolve('esbuild',{paths:[require.resolve('vite')]}));
  const temp=await mkdtemp(path.join(os.tmpdir(),'mw-question-test-'));
  t.after(()=>rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200}));
  // Bundle the real React component, its tooltip and Chinese locale read-only.
  // Keep the fixture independent of Electron preload, user data and all APIs.
  await writeFile(path.join(temp,'locale.js'),
    'import zh from '+JSON.stringify(fixtureZhLocale(app))+'; export const t=key=>zh[key];');
  await esbuild.build({
    stdin:{resolveDir:app,loader:'jsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {QuestionPanel} from '@/react-app/domains/session/modals/question-modal';
      const root=createRoot(document.getElementById('root'));
      let key=0;
      window.mount=(questions,busy)=>{
        window.replies=[];
        flushSync(()=>root.render(<QuestionPanel key={++key} questions={questions} busy={busy}
          onStop={()=>window.replies.push('stop')} onReply={answers=>window.replies.push(answers)} />));
      };
    `},
    alias:{'@/i18n':path.join(temp,'locale.js'),'@':path.join(app,'src')},
    jsx:'automatic',bundle:true,platform:'browser',define:{'process.env.NODE_ENV':'"production"'},
    outfile:path.join(temp,'bundle.js')
  });
  await writeFile(path.join(temp,'fixture.html'),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
  const script='('+exercise.toString()+')('+drive+','+JSON.stringify(input)+','+JSON.stringify(second)+','+questionSurface.toString()+')';
  const main=path.join(temp,'fixture.cjs');
  await writeFile(main,`
    const {app,BrowserWindow}=require('electron');
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
      await win.loadFile('fixture.html');
      const result=await win.webContents.executeJavaScript(${JSON.stringify(script)});
      require('fs').writeFileSync('result.json',JSON.stringify(result));
      app.quit();
    }).catch(error=>{console.error(error);app.exit(1)});
  `);
  const env={...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  await promisify(execFile)(binary,['--user-data-dir='+path.join(temp,'profile'),main],
    {cwd:temp,env,windowsHide:true,timeout:25000});
  const result=JSON.parse(await readFile(path.join(temp,'result.json'),'utf8'));
  assert.deepEqual(result,{single:[[['甲']]],multi:[[['甲'],['甲']]],unexpected:[],stops:['stop']});
});
