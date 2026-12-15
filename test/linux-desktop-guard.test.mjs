import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,appendFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {runInNewContext} from 'node:vm';
import {lookupPosixDesktop} from '../src/platform-process.mjs';
import {evaluate} from '../src/lib-cdp.mjs';
import {linuxSandboxTarget,checkLinuxSandbox} from '../src/linux-sandbox.mjs';
import {orderDesktopJobs,trackDesktopFailures} from '../src/desktop-batch.mjs';
import {reloadAndVerify,reloadPhase} from '../src/reload-readiness.mjs';
import {createCollector} from '../src/collector.mjs';

test('Linux defaults to public prod, checks service and port, only suggests install for missing units',async()=>{
  const target=linuxSandboxTarget({},'arm64');
  assert.equal(target.service,'MobileWorkSandbox.service');
  assert.equal(target.port,34261);
  assert.equal(target.mode,'prod');
  assert.equal(linuxSandboxTarget({MOBILEWORK_ENV:'uat'},'x64').port,34262);
  let calls=0;
  function check(load,active,ok=false) {
    return checkLinuxSandbox('/tmp/MW client',{},{
      arch:'arm64',
      run:async(cmd,args)=>{
        assert.equal(cmd,'systemctl');
        assert.deepEqual(args.slice(0,2),['show',target.service]);
        return {stdout:'LoadState='+load+'\nActiveState='+active+'\n'};
      },
      probe:async port=>{calls++;assert.equal(port,target.port);return ok;}
    });
  }
  await assert.rejects(check('not-found','inactive'),/未安装[\s\S]+MOBILEWORK_ENV=prod[\s\S]+linux-arm64\/setup.sh/);
  await assert.rejects(check('loaded','inactive'),/systemctl start MobileWorkSandbox/);
  await assert.rejects(checkLinuxSandbox('/tmp',{}, {arch:'arm64',run:async()=>{throw Error();}}),/无法查询 systemd/);
  assert.equal(calls,0);
  await assert.rejects(check('loaded','active'),/端口不可连接/);
  assert.deepEqual(await check('loaded','active',true),target);
  assert.equal(calls,2);
});

test('Linux shared CDP fd binds only a proven Electron family and rechecks the listener',async()=>{
  const command='10 1 /opt/electron\n11 10 /opt/electron --type=zygote\n12 11 /opt/electron --type=renderer --remote-debugging-port=9223 --user-data-dir=/tmp/q --app-path=/tmp/c\n';
  const time=' 0'.repeat(17)+' 155';
  function lookup({ps=command,wrong=false,change=false}={}){
    let snapshots=0;
    return lookupPosixDesktop('http://127.0.0.1:9223',undefined,{
      platform:'linux',
      execFn:async name=>({stdout:name==='ps'?ps:'LISTEN 0 10 127.0.0.1:9223 0.0.0.0:* users:(("electron",pid=12,fd=22),("electron",pid='+(++snapshots>1&&change?21:10)+',fd=22))'}),
      readlinkFn:async file=>wrong&&file.includes('/11/')?'/other/electron':'/opt/electron',
      readFileFn:async file=>{const id=Number(file.split('/')[2]);return id+' (electron) S '+(id===10?1:id-1)+time;}
    });
  }
  const bound=await lookup();
  assert.equal(bound.pid,10);
  assert.deepEqual(bound.profiles,['/tmp/q']);
  assert.deepEqual(bound.appPaths,['/tmp/c']);
  await assert.rejects(lookup({ps:command.replace('12 11 /opt/electron --type=renderer','12 1 /opt/electron')}),/多个监听/);
  await assert.rejects(lookup({wrong:true}),/多个监听/);
  await assert.rejects(lookup({change:true}),/已更换/);
});

test('Linux shared CDP fd accepts inherited-FD child sidecar (e.g. bun) under Electron main',async()=>{
  const ps=[
    '3728054 3728037 /opt/mw/electron ./electron/main.mjs',
    '3728359 3728054 /proc/self/exe --type=utility --utility-sub-type=network.mojom.NetworkService --user-data-dir=/home/u/.mobilework_dev/electron-dev',
    '3730181 3728054 /opt/mw/sidecars/bun /opt/mw/serve.ts --port 33731',
  ].join('\n')+'\n';
  function lookup({bunStart=200,bunExe='/opt/mw/sidecars/bun',bunPpid=3728054}={}){
    return lookupPosixDesktop('http://127.0.0.1:9223',undefined,{
      platform:'linux',
      execFn:async name=>({stdout:name==='ps'?ps:'LISTEN 0 10 127.0.0.1:9223 0.0.0.0:* users:(("bun",pid=3730181,fd=66),("electron",pid=3728054,fd=66))'}),
      readlinkFn:async file=>file.includes('/3730181/')?bunExe:'/opt/mw/electron',
      readFileFn:async file=>{
        if(file.includes('/3728054/')) return '3728054 (electron) S 3728037'+' 0'.repeat(17)+' 155';
        return '3730181 (bun) S '+bunPpid+' 0'.repeat(17)+' '+bunStart;
      },
    });
  }
  const bound=await lookup();
  assert.equal(bound.pid,3728054);
  assert.deepEqual(bound.profiles,['/home/u/.mobilework_dev/electron-dev']);
  await assert.rejects(lookup({bunStart:100}),/多个监听/);
  await assert.rejects(lookup({bunExe:'/other/electron'}),/多个监听/);
  await assert.rejects(lookup({bunPpid:1}),/多个监听/);
});

test('CDP evaluate formats plain thrown object previews instead of bare Object',async()=>{
  const client={
    async send(method,params){
      assert.equal(method,'Runtime.evaluate');
      assert.equal(params.generatePreview,true);
      return {
        exceptionDetails:{
          text:'Uncaught (in promise)',
          exception:{
            type:'object',
            description:'Object',
            preview:{
              properties:[
                {name:'code',type:'string',value:'MW100000001'},
                {name:'causeCode',type:'string',value:'execution_identity_stale'},
                {name:'message',type:'string',value:'身份已变更'},
              ],
            },
          },
        },
      };
    },
  };
  await assert.rejects(
    evaluate(client,'Promise.reject({code:"MW100000001"})',{awaitPromise:true}),
    error=>error.code==='CDP_EVALUATION_ERROR' &&
      error.message.includes('MW100000001') &&
      error.message.includes('execution_identity_stale') &&
      error.message !== 'Object'
  );
});

test('recovery runs last and only recurring renderer failures open a circuit',()=>{
  const ids=['SES-RELOAD-LIVE','SES-SSE-LIVE','FIL-21','WS-ABA-LIVE','OPS-C03'];
  assert.deepEqual(orderDesktopJobs(ids.map(case_id=>({case_id}))).map(j=>j.case_id),
    ['FIL-21','OPS-C03','WS-ABA-LIVE','SES-RELOAD-LIVE','SES-SSE-LIVE']);
  const track=trackDesktopFailures();
  const fail={renderer_workspace:{tokenPresent:false,connected:false},error:{code:'DESKTOP_WORKSPACE_ROUTE_UNREADY'}};
  assert.equal(track({...fail,case_id:'one'}),undefined);
  track({renderer_workspace:{ready:true}});
  assert.equal(track({...fail,case_id:'two'}),undefined);
  track({status:'completed'}); // no UI probe
  assert.deepEqual(track({...fail,case_id:'three'}).caseIds,['two','three']);
  assert.equal(track({...fail,turns:[{}]}),undefined);
});

function fixture(connectedAfterReload) {
  const args={row:{},signal:new AbortController().signal,ws:{id:'ws_a',path:'/ws'},sid:'ses_1',
    origin:'http://127.0.0.1:7777',route:'#/a',timeoutMs:2000,pollMs:2,probeRetryMs:10};
  const counts={reload:0,bindings:0,models:0};
  const view={connected:true,tokenPresent:true,baseUrl:args.origin,selectedWorkspaceId:'ws_a',
    selectedSessionId:args.sid,workspaces:[{id:'ws_a',path:'/ws'}]};
  let reads=0;
  args.client={async send(method,params){
    if(method==='Page.reload'){counts.reload++;return {};}
    assert.equal(method,'Runtime.evaluate');
    if(counts.reload && !connectedAfterReload)view.connected=view.tokenPresent=false;
    const value=runInNewContext(params.expression,{performance:{timeOrigin:++reads<=2?1:2},
      document:{readyState:'complete'},window:{__openwork:{slice:()=>view}},location:{hash:args.route},URL});
    return {result:{value}};
  }};
  args.verifyBinding=async()=>{counts.bindings++;};
  args.readEngine=async endpoint=>{
    assert.equal(endpoint,'/provider');
    return {connected:++counts.models===1?[]:['mw-auto'],all:[{id:'mw-auto',models:{auto:{}}}]};
  };
  return {args,counts,view};
}

test('reload verifies new document, workspace, lease and model after a transient failure',async()=>{
  const {args,counts}=fixture(true);
  const proof=await reloadAndVerify(args);
  assert.equal(proof.phase,'ready');
  assert.deepEqual(counts,{reload:1,bindings:2,models:2});
  assert.equal(reloadPhase({...proof.renderer,bound:false}),'workspace');
  assert.equal(reloadPhase({...proof.renderer,tokenPresent:false}),'connection');
  assert.equal(reloadPhase({...proof.renderer,loading:true}),'loading');
  assert.equal(reloadPhase({...proof.renderer,newDocument:false}),'document');
});

test('an already disconnected or unrelated document must never be reloaded',async()=>{
  const {args,counts,view}=fixture(true);
  view.connected=false;
  await assert.rejects(reloadAndVerify({...args,beforeTimeoutMs:100}),{code:'DESKTOP_RELOAD_UNREADY'});
  assert.equal(args.row.reload_readiness.phase,'before');
  assert.equal(counts.reload,0);
});

test('a disconnected renderer cannot start the next recovery action even when HTTP is healthy',async()=>{
  const {args,counts}=fixture(false);
  await assert.rejects(reloadAndVerify({...args,timeoutMs:175}),{code:'DESKTOP_RELOAD_UNREADY',blocked:true});
  assert.equal(args.row.reload_readiness.phase,'connection');
  assert.deepEqual(counts,{reload:1,bindings:0,models:0});
});

test('client diagnostics read only the bound profile delta and never persist raw console strings',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-bound-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'logs'));
  const file=path.join(root,'logs','renderer.log');
  await writeFile(file,'[model-readiness] event=await-start\n');
  const c=createCollector(root,{desktopRuntime:{pid:11,userDataDir:root}});
  c.onEvent('Runtime.consoleAPICalled',{type:'info',args:[{value:'[model-readiness] event=endpoint-unresolved attempt=2 error=PRIVATE'}]});
  await appendFile(file,'[model-readiness] event=prepare-not-ready workspace=ws_12345678 retries=3 token=PRIVATE\n');
  await writeFile(path.join(root,'logs','main.log'),'MW109050903 PRIVATE\n');
  const stats=await c.close();
  assert.equal(stats.clientDiagnostics.recorded,3);
  const rows=await readFile(path.join(root,'client-diagnostics.ndjson'),'utf8');
  assert.match(rows,/endpoint-unresolved/);
  assert.match(rows,/prepare-not-ready/);
  assert.match(rows,/MW109050903/);
  assert.doesNotMatch(rows,/PRIVATE|await-start/);
  const other=createCollector(path.join(root,'unbound'));
  assert.equal((await other.close()).clientDiagnostics.profileBound,false);
});
