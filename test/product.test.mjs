import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {inspectProduct,parseWindowsTcpListenerPids} from '../src/product.mjs';
import {resolveModelProxy} from '../src/special-model.mjs';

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
