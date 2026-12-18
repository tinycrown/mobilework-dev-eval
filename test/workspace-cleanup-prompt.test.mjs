import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { checkStartupWorkspaceCount, cleanPeriodicWorkspaces, filterRemovableQaWorkspaces, promptAndCleanWorkspaces } from '../src/workspace-cleanup-prompt.mjs';
import { runCampaign } from './fixture-campaign.mjs';

const log = () => {};
const qa = (id, name, folder) => ({id, name, workspaceType:'local', path:folder});

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'mw-cleanup-'));
  t.after(() => rm(root,{recursive:true,force:true,maxRetries:3}));
  const outputDir = path.join(root,'runs'), runDir = path.join(outputDir,'current');
  await mkdir(runDir,{recursive:true});
  const items = [qa('mine','QA 个人看板',root)], deletes = [], rows = [];
  const client = {
    healthy:true,
    listQaWorkspaces:async () => ({items:structuredClone(items)}),
    removeQaWorkspace:async id => {
      deletes.push(id);
      const i=items.findIndex(w=>w.id===id);
      if(i<0)throw Error('unknown workspace');
      items.splice(i,1);
      return {ok:true, deleted:true, persisted:true, items:structuredClone(items)};
    },
  };
  async function add(id, {past=false, peer=false}={}) {
    const folder = path.join(past ? path.join(outputDir,'previous') : runDir,'cases',id);
    const workspace = path.join(folder,'workspace');
    await mkdir(workspace,{recursive:true});
    const row = {case_id:id,run_id:'12345678-1111-1234-1234-123456789012',workspace,workspaceId:id,workspaceCreated:true,status:'completed'};
    items.push(qa(id,'QA '+id+' 12345678',workspace));
    if(peer) {
      const other = path.join(folder,'workspace-B');
      await mkdir(other);
      row.peerWorkspaceId=id+'-B';
      row.peerWorkspaceCreated=true;
      items.push(qa(row.peerWorkspaceId,'QA '+id+' B 12345678',other));
    }
    if (past) {
      delete row.workspaceCreated; // old result.json files predate the created flag
      await writeFile(path.join(folder,'result.json'),JSON.stringify(row));
      await writeFile(path.join(outputDir,'previous','run.json'),JSON.stringify({
        runId:'previous',status:'completed',ended_at:Date.now(),cases:[row],
      }));
    } else rows.push(row);
    return row;
  }
  return {root,items,deletes,client,rows,runDir,outputDir,add,
    start:opts=>promptAndCleanWorkspaces({client,log,isInteractive:true,config:{outputDir},...opts}),
    periodic:opts=>cleanPeriodicWorkspaces({client,log,runDir,rows,completedDesktopCount:10,...opts})};
}

test('QA candidates require an unambiguous local ID, path and non-default registration', () => {
  const a=qa('a','QA A',os.tmpdir());
  const items=[a,{...a,id:'default',isDefault:true},{...a,id:'remote',workspaceType:'remote'},
    {...a,id:'unknown',workspaceType:undefined},{...a,id:'personal',name:'个人'},
    {...a,id:'no-path',path:null},{...a,id:'duplicate'},{...a,id:'duplicate'}];
  assert.deepEqual(filterRemovableQaWorkspaces(items).map(w=>w.id),['a']);
});

test('startup never prompts for QA lookalikes or a still-running campaign', async t => {
  const f=await fixture(t);
  await f.add('SES-02',{past:true});
  await writeFile(path.join(f.outputDir,'previous','run.json'),JSON.stringify({runId:'previous',status:'running'}));
  const r=await f.start({ask:()=>assert.fail('must not ask')});
  assert.equal(r.action,'none');
  assert.deepEqual(f.deletes,[]);
});

test('a negative startup answer protects historical IDs during periodic cleanup, including a paired workspace', async t => {
  const f=await fixture(t);
  await f.add('HISTORY',{past:true});
  assert.equal((await f.start({ask:async()=>'n'})).action,'kept');
  await f.add('INT-04',{peer:true});
  const r=await f.periodic();
  assert.equal(r.action,'cleaned');
  assert.deepEqual(f.deletes,['INT-04','INT-04-B']);
  assert.deepEqual(f.items.map(w=>w.id),['mine','HISTORY']);
  assert.equal((await f.start({ask:async()=>'y'})).removed,1);
  assert.deepEqual(f.items.map(w=>w.id),['mine']);
});

test('runtime change after confirmation or before periodic cleanup prevents every DELETE',async t=>{
  const f=await fixture(t);
  const verifyRuntime=async()=>{throw Object.assign(Error('replaced'),{code:'DESKTOP_TARGET_CHANGED'});};
  await f.add('HISTORY',{past:true});
  await assert.rejects(f.start({ask:async()=>'y',verifyRuntime}),{code:'DESKTOP_TARGET_CHANGED'});
  await f.add('CURRENT');
  await assert.rejects(f.periodic({verifyRuntime}),{code:'DESKTOP_TARGET_CHANGED'});
  assert.deepEqual(f.deletes,[]);
});

test('noninteractive startup, keep and explicit cleanup preserve unrelated registrations', async t => {
  const f=await fixture(t);
  await f.add('HISTORY',{past:true});
  const config={outputDir:f.outputDir};
  assert.equal((await f.start({isInteractive:false})).action,'skipped-noninteractive');
  assert.equal((await f.start({config:{...config,cleanWorkspaces:false}})).action,'skipped-by-flag');
  assert.deepEqual(f.deletes,[]);
  assert.equal((await f.start({config:{...config,cleanWorkspaces:true},isInteractive:false})).action,'cleaned');
  assert.deepEqual(f.deletes,['HISTORY']);
});

test('a workspace made default while awaiting confirmation is protected',async t=>{
  const f=await fixture(t);
  await f.add('HISTORY',{past:true});
  const r=await f.start({ask:async()=>{f.items[1].isDefault=true;return 'yes';}});
  assert.equal(r.action,'protected');
  assert.deepEqual(f.deletes,[]);
});

test('periodic cleanup skips unresolved, reused, renamed, excluded and path-escaped registrations',async t=>{
  const f=await fixture(t);
  (await f.add('PENDING')).desktop_transition_guard={status:'unresolved'};
  (await f.add('BUSY')).status='running';
  (await f.add('REUSED')).workspaceCreated=false;
  await f.add('EXCLUDED');
  await f.add('RENAMED');
  f.items.at(-1).name='QA 新名称';
  await f.add('REPLACED');
  f.items.at(-1).id='different';
  const escaped=await f.add('ESCAPED');
  await rm(escaped.workspace,{recursive:true});
  await symlink(f.root,escaped.workspace,process.platform==='win32'?'junction':'dir');
  assert.equal((await f.periodic({excludeIds:['EXCLUDED']})).action,'none');
  assert.deepEqual(f.deletes,[]);
});

test('DELETE requires positive receipts, persistence and a fresh unfiltered GET before counting success',async t=>{
  const f=await fixture(t);
  for(const id of ['OK','FALSE','VOLATILE','ERROR','STILL'])await f.add(id);
  const remove=f.client.removeQaWorkspace;
  f.client.removeQaWorkspace=async id=>{
    if(id==='FALSE')return {ok:true,deleted:false,persisted:true};
    if(id==='ERROR')throw Error('HTTP 500');
    if(id==='STILL'){
      f.items.find(w=>w.id===id).name='个人';
      return {ok:true,deleted:true,persisted:true};
    }
    const result=await remove(id);
    if(id==='VOLATILE')result.persisted=false;
    return result;
  };
  const r=await f.periodic();
  assert.deepEqual([r.action,r.removed,r.failed,r.unverified],['partial',1,3,1]);
  assert.equal(r.receipts.find(x=>x.id==='VOLATILE').status,'unverified');
});

test('failed enumeration, zero successful removals and failed verification are distinct',async t=>{
  const f=await fixture(t);
  await f.add('ONE');
  const list=f.client.listQaWorkspaces;
  f.client.listQaWorkspaces=async()=>{throw Error('list failed');};
  assert.equal((await f.periodic()).action,'list-failed');
  f.client.listQaWorkspaces=list;
  const remove=f.client.removeQaWorkspace;
  f.client.removeQaWorkspace=async()=>{throw Error('HTTP 500');};
  assert.equal((await f.periodic()).action,'remove-failed');
  f.client.removeQaWorkspace=async id=>{
    const receipt=await remove(id);
    f.client.listQaWorkspaces=async()=>{throw Error('missing verification');};
    return receipt;
  };
  const r=await f.periodic();
  assert.deepEqual([r.action,r.removed,r.unverified],['unverified',0,1]);
});

test('changed identity and cancellation cannot be swallowed as ordinary cleanup failures',async t=>{
  const f=await fixture(t);
  await f.add('ONE');
  await f.add('TWO');
  let count=0;
  f.client.removeQaWorkspace=async()=>{count++;throw Object.assign(Error('changed'),{code:'DESKTOP_TARGET_CHANGED'});};
  await assert.rejects(f.periodic(),{code:'DESKTOP_TARGET_CHANGED'});
  await assert.rejects(f.periodic({signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal(count,1);
});

test('startup warns clearly when total workspaces exceed threshold even with zero removable items or --keep-workspaces', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 12; i++) {
    f.items.push(qa('ext-' + i, 'QA EXT-' + i + ' deadbeef', path.join(f.root, 'other-bundle', 'w' + i)));
  }
  const messages = [];
  const resNone = await f.start({ log: msg => messages.push(msg), ask: () => assert.fail('must not ask') });
  assert.equal(resNone.action, 'none');
  assert.equal(resNone.total, 13);
  assert.equal(resNone.qaTotal, 13);
  assert.match(resNone.excessWarning, /共登记 13 个工作空间[\s\S]*建议先在客户端清理历史工作空间/);
  assert.ok(messages.some(m => m.includes('共登记 13 个工作空间')));

  const keepMsgs = [];
  const resKeep = await f.start({
    log: msg => keepMsgs.push(msg),
    config: { outputDir: f.outputDir, cleanWorkspaces: false },
  });
  assert.equal(resKeep.action, 'skipped-by-flag');
  assert.equal(resKeep.total, 13);
  assert.ok(keepMsgs.some(m => m.includes('共登记 13 个工作空间')));

  const probeMsgs = [];
  const probeSummary = await checkStartupWorkspaceCount({ client: f.client, log: msg => probeMsgs.push(msg) });
  assert.equal(probeSummary.total, 13);
  assert.equal(probeSummary.qaTotal, 13);
  assert.ok(probeMsgs.some(m => m.includes('共登记 13 个工作空间')));
});

async function batch(t,{n=11,config={},stop=false,changeIdentity=false,failRemoval=false,unresolved=false}={}) {
  const f=await fixture(t);
  const caseIds=Array.from({length:n},(_,i)=>'QA-'+(i+1));
  const datasetRoot=path.join(f.root,'selected');
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot,'catalog.jsonl'),caseIds.map(case_id=>JSON.stringify({
    case_id,title:'隔离编排检查',group:'mobilework-basic-15',source:'mobilework-v1.1',driver:'conversation',
    input:{prompt:'测试',files:[]},expected:{oracle:{answer:'ok'}},trace:{join_keys:['operationId']},
  })).join('\n')+'\n');
  let started=0;
  const before=[], attempts=[];
  const remove=f.client.removeQaWorkspace;
  f.client.removeQaWorkspace=async id=>{
    attempts.push(started);
    if(changeIdentity)throw Object.assign(Error('changed'),{code:'DESKTOP_TARGET_CHANGED'});
    if(failRemoval)throw Error('HTTP 500');
    return remove(id);
  };
  f.client.run=async(job,row)=>{
    before.push(f.items.map(w=>w.id));
    started++;
    row.workspaceId=job.case_id;
    row.workspaceCreated=true;
    f.items.push(qa(job.case_id,'QA '+job.case_id+' '+job.run_id.slice(0,8),job.workspace));
    if(stop && started===10)throw Error('injected failure');
    if(unresolved)row.desktop_transition_guard={status:'unresolved',reason:'submitted'};
  };
  const r=await runCampaign({clientRoot:f.root,datasetRoot,outputDir:f.outputDir,caseIds,
    cdpUrl:'http://127.0.0.1:39732',logFiles:[],connectTimeoutMs:2000,loginTimeoutMs:2000,...config},
    {log,connect:async()=>f.client,maxFlowErrors:stop?1:undefined,lateRecoveryTimeoutMs:0});
  const disk=JSON.parse(await readFile(path.join(r.dir,'run.json'),'utf8'));
  const report=await readFile(path.join(r.dir,'报告.md'),'utf8');
  return {r,started,before,attempts,report,history:disk.workspaceCleanupHistory??[]};
}

test('campaign defaults periodic cleanup to every 2 completed desktop jobs',async t=>{
  const result=await batch(t,{n:5});
  assert.equal(result.started,5);
  assert.deepEqual(result.before[2],['mine']);
  assert.deepEqual(result.before[4],['mine']);
  assert.deepEqual(result.history.map(x=>[x.completedDesktopCount,x.removed]),[[2,2],[4,2]]);
  assert.equal(result.r.rows.every(x=>x.status==='completed'),true);
});

test('campaign records cleanups before desktop jobs 11 and 21, never dropping a personal QA name',async t=>{
  const result=await batch(t,{n:21,config:{cleanWorkspaceEvery:10}});
  assert.equal(result.started,21);
  assert.deepEqual(result.before[10],['mine']);
  assert.deepEqual(result.before[20],['mine']);
  assert.deepEqual(result.history.map(x=>[x.completedDesktopCount,x.removed]),[[10,10],[20,10]]);
  assert.equal(result.r.rows.every(x=>x.status==='completed'),true);
  assert.match(result.report,/完成 20 道桌面题后 \| 完成 \| 10 \| 0/);
});

test('reaching maxFlowErrors on job 10 cancels job 11 with no cleanup',async t=>{
  const result=await batch(t,{stop:true,config:{cleanWorkspaceEvery:10}});
  assert.equal(result.started,10);
  assert.equal(result.r.state.status,'stopped');
  assert.equal(result.r.rows[10].status,'cancelled');
  assert.deepEqual(result.attempts,[]);
  assert.deepEqual(result.history,[]);
});

test('an unresolved previous submission blocks both cleanup and the next desktop job',async t=>{
  const r=await batch(t,{n:2,config:{cleanWorkspaceEvery:1},unresolved:true});
  assert.equal(r.started,1);
  assert.deepEqual(r.history,[]);
  assert.deepEqual(r.attempts,[]);
  assert.equal(r.r.rows[1].status,'blocked');
});

test('no periodic cleanup on the final case or when disabled',async t=>{
  for (const config of [{cleanWorkspaceEvery:2},{cleanWorkspaceEvery:0},{cleanWorkspaces:false,cleanWorkspaceEvery:1}]) {
    const result=await batch(t,{n:2,config});
    assert.equal(result.started,2);
    assert.deepEqual(result.attempts,[]);
    assert.deepEqual(result.history,[]);
  }
});

test('registry request failure permits the next case, identity change blocks it',async t=>{
  const opts={n:2,config:{cleanWorkspaceEvery:1}};
  const transient=await batch(t,{...opts,failRemoval:true});
  assert.equal(transient.started,2);
  assert.equal(transient.history[0].action,'remove-failed');
  const changed=await batch(t,{...opts,changeIdentity:true});
  assert.equal(changed.started,1);
  assert.equal(changed.history[0].action,'target-changed');
  assert.equal(changed.r.rows[1].error.code,'DESKTOP_TARGET_CHANGED');
});
