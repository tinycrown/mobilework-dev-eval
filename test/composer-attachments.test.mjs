import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import os from 'node:os';
import {runInNewContext} from 'node:vm';
import {loadConfig} from '../src/config.mjs';
import {draftAttachments} from '../src/dev-turn.mjs';

function inlineFixture(){
  const record={names:['one.csv'],token:'qa',route:'#/workspace/ws_test/session',workspaceId:'ws_test',inline:true};
  const visible={getClientRects:()=>[{}],closest:()=>null};
  const host={nodeName:'SPAN'};
  const model={id:'a1',name:'one.csv',file:new File(['fixture'],'one.csv')};
  const props={memoizedProps:{attachments:[model]}};
  const button={isConnected:true,disabled:false,matches:()=>true,getAttribute:()=>model.id,
    __reactFiber$fixture:{return:props},click:()=>{button.clicked=true;}};
  const chip={...visible,tagName:'SPAN',textContent:model.name,nextElementSibling:button,
    closest:sel=>sel==='[data-composer-attachment]'?host:sel==='[data-attachment-chip]'?{getAttribute:()=>model.id}:null};
  const span=textContent=>({textContent,nodeName:'SPAN',matches:()=>true,firstChild:{nodeType:3,textContent}});
  const anchor=span('\u200b');
  const paragraph={nodeName:'P',childNodes:[host,anchor]};
  const editor={...visible,childNodes:[paragraph],querySelectorAll:()=>[host],
    getAttribute:()=>null,focus:()=>{document.activeElement=editor;}};
  const root={matches:()=>true,querySelector:()=>editor,querySelectorAll:()=>[chip]};
  const picker={closest:()=>root};
  const selection={isCollapsed:true,collapse(node){this.anchorNode=node;}};
  const document={querySelector:()=>picker,getSelection:()=>selection,
    querySelectorAll:sel=>sel==='input'?[picker]:sel.startsWith('[contenteditable')?[editor]:[]};
  const ctx={record,document,File,window:{},location:{hash:record.route},localStorage:{getItem:()=>record.workspaceId}};
  const step=(op,expected='')=>runInNewContext('('+draftAttachments.toString()+')("input",record,op,expected)',{...ctx,op,expected});
  return {step,model,button,props,host,anchor,paragraph,editor,selection,span};
}

test('only a verified Lexical prefix is excluded from the draft and the caret is placed after it',()=>{
  const f=inlineFixture();
  assert.deepEqual([...f.step()],['one.csv']);
  assert.equal(f.step('claim').status,'claimed');
  assert.equal(f.step('focus').status,'ready');
  assert.equal(f.selection.anchorNode,f.anchor.firstChild);
  f.selection.anchorNode=f.host;
  assert.equal(f.step('ready').reason,'caret-changed');
  f.paragraph.childNodes=[f.host,f.span('one.csv'),{nodeName:'BR'},{nodeName:'BR'}];
  f.editor.childNodes.push({nodeName:'P',childNodes:[f.span(' one.csv ')]});
  assert.equal(f.step('read').value,'one.csv\n\n one.csv ');
  assert.equal(f.step('remove','one.csv').reason,'text-changed');
  assert.ok(!f.button.clicked);
});

test('unknown decorators, stale File identities and text changed during staging are never removed',()=>{
  const f=inlineFixture();
  f.paragraph.childNodes.push(f.span('原草稿'));
  assert.equal(f.step('claim').status,'preserved');
  f.paragraph.childNodes.pop();
  assert.equal(f.step('claim').status,'claimed');
  f.paragraph.childNodes.push({nodeName:'SPAN',matches:()=>false});
  assert.equal(f.step('remove').reason,'unknown-draft-structure');
  f.paragraph.childNodes.pop();
  f.props.return={stateNode:{current:{}}};
  f.props.alternate={memoizedProps:{attachments:[{...f.model,file:new File(['fixture'],'one.csv')}]}};
  assert.equal(f.step('read').reason,'attachment-ownership-unconfirmed');
  assert.equal(f.step('remove').reason,'attachment-ownership-unconfirmed');
  assert.ok(!f.button.clicked);
  f.props.alternate.memoizedProps.attachments=[f.model];
  assert.equal(f.step('remove').status,'attempted');
  assert.ok(f.button.clicked);
});

async function exercise(win,turnModule,temp){
  const {exerciseDesktopJob,clearFailedDraft}=await import(turnModule);
  const wc=win.webContents,js=expression=>wc.executeJavaScript(expression);
  wc.debugger.attach('1.3');
  const client={send:(method,params)=>wc.debugger.sendCommand(method,params)};
  const ws={id:'ws_test'}, row={turns:[]};
  const prompt='读文件一\n\n读文件二\n';
  const job={input_dir:temp,attachments:[temp+'/one.csv',temp+'/two.txt'],permission_mode:'default',prompts:[prompt]};
  const stop=Error('fixture completed');
  try{
    await exerciseDesktopJob({job,client,ws,row,signal:AbortSignal.timeout(8000),save:async()=>{},
      onCheckpoint:stage=>{if(stage==='send-clicked')throw stop;}});
  }catch(err){if(err!==stop)throw err;}
  const submitted=await js('window.submitted');
  // The local button only observes the draft. Simulate a rejected draft before submission.
  const {submitted_at,...turn}=row.turns[0];
  const clear=()=>clearFailedDraft(client,row,turn,new Set([ws.id]));
  await js('window.swapFile()');
  const changed=await clear();
  await js('window.restoreFiles()');
  const cleared=await clear();
  const after=await js('window.inspectDraft()');
  return {submitted,changed,cleared,after};
}

const binary=process.env.MOBILEWORK_EVAL_TEST_ELECTRON;
test('hidden Electron uses real Lexical attachment decorators, exact multiline text and owned cleanup',{
  skip:!binary && 'Set MOBILEWORK_EVAL_TEST_ELECTRON to the installed Electron executable',timeout:40000
},async t=>{
  const config=await loadConfig();
  const app=path.resolve(process.env.MOBILEWORK_EVAL_TEST_CLIENT_ROOT || config.clientRoot,'apps','app');
  const composer='react-app/domains/session/surface/composer';
  if(!existsSync(path.join(app,'src',composer,'composer-attachment-node.tsx')))return t.skip('Legacy editor has no attachment decorator');
  const require=createRequire(path.join(app,'package.json'));
  const esbuild=require(require.resolve('esbuild',{paths:[require.resolve('vite')]}));
  const temp=await mkdtemp(path.join(os.tmpdir(),'mw-composer-test-'));
  t.after(()=>rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200}));
  for(const name of ['one.csv','two.txt'])await writeFile(path.join(temp,name),'fixture');
  await writeFile(path.join(temp,'locale.js'),'export const t=key=>key;');
  await esbuild.build({
    stdin:{resolveDir:app,loader:'jsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {LexicalPromptEditor} from '@/${composer}/editor';
      const root=createRoot(document.getElementById('root'));
      const mentions={};
      let initial;
      function Fixture(){
        const [draft,setDraft]=useState('');
        const [files,setFiles]=useState([]);
        const update=items=>new Promise(resolve=>{setFiles(items);setTimeout(resolve,90)});
        window.swapFile=()=>update(initial.map(f=>({...f,file:new File(['other'],f.name)})));
        window.restoreFiles=()=>update(initial);
        window.inspectDraft=()=>({draft,files:files.map(f=>f.name)});
        return <div data-home-guide="composer">
          <LexicalPromptEditor attachments={files} onRemoveAttachment={id=>setFiles(list=>list.filter(f=>f.id!==id))}
             disabled={false} value={draft} mentions={mentions} placeholder="" onChange={setDraft} onSubmit={()=>{}}/>
          <div>
            <input type="file" multiple onChange={e=>{
              initial=[...e.target.files].map((file,i)=>({id:'a'+i,file,name:file.name,kind:'file'}));
              setFiles(initial);
              e.target.value='';
            }}/>
            <div><div data-composer-toolbar-items=""/></div>
          </div>
          <button aria-label="权限">默认权限</button>
          <button aria-label="运行任务" onClick={()=>window.submitted=window.inspectDraft()}>Send</button>
        </div>;
      }
      root.render(<Fixture/>);
    `},
    alias:{'@/i18n':path.join(temp,'locale.js'),'@':path.join(app,'src')},
    jsx:'automatic',bundle:true,platform:'browser',format:'esm',
    define:{'process.env.NODE_ENV':'"production"','import.meta.env.BASE_URL':'"/"'},
    outfile:path.join(temp,'bundle.js')
  });
  await writeFile(path.join(temp,'fixture.html'),`
    <!doctype html><meta charset="utf-8"><div data-testid="workspace-section-header">QA</div>
    <div data-testid="workspace-scroll"><div id="ws_test"><div data-workspace-row-header><div data-workspace-actions>
      <button data-slot="tooltip-trigger" onclick="localStorage.setItem('mobilework.react.newTaskDraftWorkspace','ws_test');location.hash='#/workspace/ws_test/session'">New</button>
    </div></div></div></div>
    <div id="root"></div><script type="module" src="bundle.js"></script>`);
  const main=path.join(temp,'fixture.cjs');
  await writeFile(main,`
    const {app,BrowserWindow}=require('electron');
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
      await win.loadFile('fixture.html');
      const result=await (${exercise})(win,${JSON.stringify(new URL('../src/dev-turn.mjs',import.meta.url).href)},__dirname);
      require('fs').writeFileSync('result.json',JSON.stringify(result));
      app.quit();
    }).catch(error=>{console.error(error);app.exit(1)});
  `);
  const env={...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  await promisify(execFile)(binary,['--user-data-dir='+path.join(temp,'profile'),main],
    {cwd:temp,env,windowsHide:true,timeout:25000});
  const result=JSON.parse(await readFile(path.join(temp,'result.json'),'utf8'));
  assert.deepEqual(result.submitted,{draft:'读文件一\n\n读文件二\n',files:['one.csv','two.txt']});
  assert.equal(result.changed.status,'preserved',JSON.stringify(result));
  assert.equal(result.cleared.status,'cleared',JSON.stringify(result));
  assert.deepEqual(result.after,{draft:'',files:[]});
});
