import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {inspectProduct,parseWindowsTcpListenerPids} from '../src/product.mjs';
import {resolveModelProxy} from '../src/special-model.mjs';
import {runCampaign} from '../src/campaign.mjs';

test('Windows listener scan retains distinct loopback and wildcard owners with localized states',()=>{
  const netstat=[
    '  TCP    127.0.0.1:9241      0.0.0.0:0           LISTENING         12544',
    '  TCP    [::1]:9241           [::]:0                  侦听              12544',
    '  TCP    [::]:9241            [::]:0                  EN ECOUTE        19200',
    '  TCP    0.0.0.0:9241          0.0.0.0:0           LISTENING         25000',
    '  TCP    127.0.0.1:9241      127.0.0.1:48790     ESTABLISHED      26000',
    '  TCP    127.0.0.1:19241     0.0.0.0:0           LISTENING         27000',
    '  TCP    192.168.0.1:9241    0.0.0.0:0           LISTENING         28000',
    '  UDP    127.0.0.1:9241      *:*                                      29000',
  ].join('\r\n');
  assert.deepEqual(parseWindowsTcpListenerPids(netstat,9241),[12544,19200,25000]);
  assert.deepEqual(parseWindowsTcpListenerPids(netstat,9241,['127.0.0.1']),[12544]);
  assert.deepEqual(parseWindowsTcpListenerPids(netstat,9242),[]);
});

async function fixture(t) {
  const temp=await mkdtemp(path.join(os.tmpdir(),'mw-eval-runtime-profile-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const clientRoot=path.join(temp,'checkout'),active=path.join(temp,'actual QA profile'),fallback=path.join(temp,'default profile');
  const app=path.join(clientRoot,'apps','desktop','electron');
  const packageDir=path.join(clientRoot,'packages','mobilework-paths');
  const exe=path.join(clientRoot,process.platform==='win32'?'electron.exe':'electron');
  await Promise.all([app,packageDir,active,fallback].map(directory=>mkdir(directory,{recursive:true})));
  await Promise.all([
    writeFile(exe,'fixture executable path only'),
    writeFile(path.join(app,'app-identity.cjs'),'module.exports={resolveAppIdentity:()=>({dataDirName:"fixture"})}'),
    writeFile(path.join(packageDir,'index.mjs'),
      'export const resolveElectronUserDataDir=()=>'+JSON.stringify(fallback)+';'),
    writeFile(path.join(app,'desktop-path-context.mjs'),`
      import path from 'node:path';
      export const createDesktopPathContext=({userDataDir})=>({runtime:{
        modelProxyPortPath:path.join(userDataDir,'model-proxy-port'),
        engineTraceRegistryPath:path.join(userDataDir,'engine.ndjson'),
        modelTraceRegistryPath:path.join(userDataDir,'model.ndjson'),
      }});
    `),
  ]);
  const config={clientRoot,cdpUrl:'http://127.0.0.1:9241'};
  return {config,active:await realpath(active),fallback,app,instance:{pid:39020,exe,profiles:[active,active],appPaths:[app]}};
}

test('runtime evidence and proxy port use the profile of the listening Electron instance',async t=>{
  const {config,active,fallback,instance}=await fixture(t);
  const meta=await inspectProduct(config,{lookupDesktop:async cdpUrl=>{
    assert.equal(cdpUrl,config.cdpUrl);
    return instance;
  }});
  assert.deepEqual(meta.desktopRuntime,{pid:instance.pid,userDataDir:active});
  assert.equal(meta.modelProxyPortFile,path.join(active,'model-proxy-port'));
  assert.deepEqual(meta.traceFiles,[path.join(active,'model.ndjson'),path.join(active,'engine.ndjson')]);
  const offline=await inspectProduct(config,{live:false,lookupDesktop:()=>assert.fail('planning must not query a listener')});
  assert.equal(offline.modelProxyPortFile,path.join(fallback,'model-proxy-port'));
});

test('runtime mismatches cannot lend another profile to strict tracing or model tests',async t=>{
  const {config,fallback,instance}=await fixture(t);
  for (const [selected,lookup,error] of [
    [{...config,electronUserData:fallback},instance,/配置的 Electron 用户目录/],
    [{...config,electronUserData:fallback},{...instance,profiles:[]},/无法唯一确认/],
    [config,{...instance,profiles:[...instance.profiles,fallback]},/无法唯一确认/],
    [config,{...instance,appPaths:[fallback]},/应用目录与被测工作树不一致/],
  ]) {
    const meta=await inspectProduct(selected,{lookupDesktop:async()=>lookup});
    assert.match(meta.runtimeBindingError,error);
    assert.deepEqual(meta.traceFiles,[]);
    assert.equal(meta.modelProxyPortFile,undefined);
    await assert.rejects(resolveModelProxy(selected,new AbortController().signal,meta),{
      blocked:true,code:'MODEL_PROXY_RUNTIME_UNBOUND',
    });
  }
});

test('probe and desktop runs block missing bindings before attaching or cleaning',async t=>{
  const {config}=await fixture(t);
  const cfg={...config,datasetRoot:config.clientRoot,outputDir:path.join(config.clientRoot,'runs'),
    caseIds:['SES-01'],logFiles:[],cleanWorkspaces:true};
  await writeFile(path.join(cfg.datasetRoot,'catalog.jsonl'),JSON.stringify({case_id:'SES-01',
    source:'mobilework-v1.1',driver:'conversation',input:{prompt:'test',files:[]}})+'\n');
  let attachments=0;
  for(const mode of ['probe','run','plan']) {
    for(const failure of [null,'目录与被测工作树不一致']) {
      const result=await runCampaign(cfg,{mode,log:()=>{},
        inspect:async()=>({traceFiles:[],warnings:[],runtimeBindingError:failure}),
        connect:async()=>{attachments++;throw Error('unexpected attach');}});
      if(mode==='plan')assert.equal(result.exitCode,0);
      else {
        assert.equal(result.exitCode,2);
        assert.equal(result.state.status,'blocked');
        assert.equal(result.state.error.code,'DESKTOP_RUNTIME_UNBOUND');
        assert.equal(result.state.workspaceCleanup,undefined);
        if(mode==='run')assert.equal(result.rows[0].status,'blocked');
      }
    }
  }
  assert.equal(attachments,0);
});

test('probe rechecks the process identity and profile after login',async t=>{
  const {config,active}=await fixture(t);
  const cfg={...config,outputDir:path.join(config.clientRoot,'runs'),caseIds:[],logFiles:[]};
  const original={pid:100,creationId:'10',userDataDir:active};
  for(const replacement of [null,{...original,pid:101},{...original,creationId:'11'},
    {...original,userDataDir:cfg.clientRoot},original]) {
    const result=await runCampaign(cfg,{mode:'probe',log:()=>{},
      inspect:async()=>({traceFiles:[],warnings:[],desktopRuntime:original}),
      resolveRuntime:async()=>replacement,
      connect:async()=>({healthy:true,targetInfo:{build:{}},close(){}})});
    assert.equal(result.exitCode,replacement===original?0:2);
    if(replacement!==original)assert.equal(result.state.error.code,'DESKTOP_TARGET_CHANGED');
  }
});

test('an unpublished model proxy waits within startup and preserves caller cancellation',async t=>{
  const {config,active}=await fixture(t);
  const controller=new AbortController();
  const cancelled=Error('case cancelled');
  const timer=setTimeout(()=>controller.abort(cancelled),75);
  try {
    await assert.rejects(resolveModelProxy(config,controller.signal,{modelProxyPortFile:path.join(active,'pending-port')}),
      error=>error===cancelled);
  } finally { clearTimeout(timer); }
});
