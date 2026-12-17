import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,symlink,realpath} from 'node:fs/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {resolvePurgeTarget,info} from '../src/qa-purge-target.mjs';
import {purgeQaWorkspaces} from '../src/qa-purge.mjs';

const save=(file,data)=>writeFile(file,JSON.stringify(data));
const read=async file=>JSON.parse(await readFile(file,'utf8'));
const silent={log:()=>{},confirm:async()=>true};
const wsId=p=>'ws_'+createHash('sha256').update(p).digest('hex').slice(0,12);

async function fixture(t) {
  const dir=await realpath(await mkdtemp(path.join(tmpdir(),'mw-purge-test-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=path.join(dir,'users','testA','config','server.json');
  await mkdir(path.dirname(server),{recursive:true});
  const probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const config={cdpUrl:'http://127.0.0.1:'+probe.address().port,clientRoot:path.join(dir,'client'),outputDir:path.join(dir,'runs')};
  await new Promise(done=>probe.close(done));
  const target=await resolvePurgeTarget(config,server);
  const runId='2026-12-16T08-07-42-037Z-LlY7Wd';
  const run=path.join(config.outputDir,runId),home=path.join(run,'cases','INT-04');
  const folder=path.join(home,'workspace'),peer=path.join(home,'workspace-B');
  for(const p of [folder,peer]) {
    await mkdir(path.join(p,'output'),{recursive:true});
    await writeFile(path.join(p,'output','answer.md'),'output');
  }
  const row={case_id:'INT-04',status:'blocked',run_id:'7abcd891-ec94-45b2-9f5e-afa2998f9518',
    workspace:folder,workspaceId:wsId(folder),workspaceCreated:true,peerWorkspaceId:wsId(peer),peerWorkspaceCreated:true};
  const batch={output:run,runId,status:'completed',ended_at:1,cases:[{case_id:row.case_id,run_id:row.run_id,status:row.status}]};
  const result=path.join(home,'result.json');
  await save(result,row);
  await save(path.join(run,'run.json'),batch);
  await writeFile(path.join(run,'报告.md'),'evidence');
  await writeFile(path.join(run,'events.ndjson'),'{"last":true}\n');
  const normal={id:'user',name:'Personal',path:path.join(dir,'personal'),workspaceType:'local',isDefault:true};
  const wa={id:row.workspaceId,name:'QA INT-04 7abcd891',workspaceType:'local',path:folder,deleted:true};
  const wb={id:row.peerWorkspaceId,name:'QA INT-04 B 7abcd891',workspaceType:'local',path:peer};
  const db={workspaces:[normal,wa,wb],authorizedRoots:[normal.path,folder,peer],setting:'keep',defaultWorkspaceBootstrap:{state:'suppressed'}};
  const ledger={version:1,entries:[normal,wa,wb].map(w=>({ownerAccountId:'testA',workspaceId:w.id,path:w.path}))};
  await save(server,db);
  await save(target.ledger,ledger);
  const purge=(opts={})=>purgeQaWorkspaces(config,target,{...silent,...opts});
  return {dir,config,target,run,home,folder,peer,row,batch,result,normal,wa,wb,db,ledger,purge};
}

test('offline purge handles hidden and visible QA entries, verifies JSON, retains evidence, and is idempotent',async t=>{
  const f=await fixture(t);
  const {purge,target,db,normal,ledger}=f;
  assert.equal((await purge({dryRun:true})).found,2);
  assert.equal((await purge({verifyOnly:true})).ok,false);
  assert.deepEqual(await read(target.server),db);
  assert.ok(await info(f.folder));
  assert.deepEqual(await purge(),{found:2,removed:2,skipped:0,failed:0,ok:true});
  assert.equal(await info(f.peer),null);
  assert.equal(await info(f.folder),null);
  assert.deepEqual(await read(target.server),{...db,workspaces:[normal],authorizedRoots:[normal.path]});
  assert.deepEqual(await read(target.ledger),{version:1,entries:ledger.entries.slice(0,1)});
  assert.deepEqual(await read(f.result),f.row);
  assert.equal(await readFile(path.join(f.run,'报告.md'),'utf8'),'evidence');
  assert.equal(await readFile(path.join(f.run,'events.ndjson'),'utf8'),'{"last":true}\n');
  assert.equal((await purge({verifyOnly:true})).ok,true);
  assert.equal((await purge()).found,0);
});

test('older package folder with no registry entry and a missing peer directory are handled independently',async t=>{
  const f=await fixture(t);
  const runs=f.config.outputDir;
  f.config.outputDir=path.join(f.dir,'new','runs');
  f.db.workspaces.splice(1,1);
  await save(f.target.server,f.db);
  await rm(f.peer,{recursive:true});
  const result=await f.purge({runsDirs:[runs]});
  assert.equal(result.removed,2);
  assert.equal(await info(f.folder),null);
  assert.deepEqual((await read(f.target.server)).authorizedRoots,[f.normal.path]);
  assert.equal((await f.purge({runsDirs:[runs],verifyOnly:true})).ok,true);
});

test('active runs, duplicate registrations, another account, unrelated and default directories are protected',async t=>{
  const f=await fixture(t);
  for(const status of ['running','checking']) {
    await save(path.join(f.run,'run.json'),{...f.batch,status});
    assert.equal((await f.purge()).skipped,2);
  }
  await save(path.join(f.run,'run.json'),f.batch);
  f.ledger.entries[1].ownerAccountId='different';
  await save(f.target.ledger,f.ledger);
  f.db.workspaces.push({...f.wb,id:'duplicate'}, {...f.wa,id:'fake',path:f.dir});
  await save(f.target.server,f.db);
  const result=await f.purge();
  assert.equal(result.ok,false);
  assert.equal(result.skipped,3);
  assert.equal(result.removed,0);
  assert.deepEqual(await read(f.target.server),f.db);
  assert.ok(await info(f.folder));
  assert.ok(await info(f.peer));
});

test('user cancellation, late receipt changes and client restart cannot be ignored',async t=>{
  const f=await fixture(t);
  const listener=createServer(s=>s.destroy()).listen(0,'127.0.0.1');
  await once(listener,'listening');
  const old=f.config.cdpUrl;
  f.config.cdpUrl='http://127.0.0.1:'+listener.address().port;
  try {await assert.rejects(f.purge(),/退出测试客户端/);}
  finally {listener.close();}
  f.config.cdpUrl=old;
  assert.equal((await f.purge({confirm:async()=>false})).ok,false);
  await assert.rejects(f.purge({confirm:async()=>{
    await save(f.result,{...f.row,workspaceCreated:false});
    return true;
  }}),/发生变化/);
  assert.deepEqual(await read(f.target.server),f.db);
  assert.ok(await info(f.folder));
});

test('a redirected workspace and a protected peer cannot authorize file deletion',async t=>{
  const f=await fixture(t);
  await rm(f.folder,{recursive:true});
  const outside=path.join(f.dir,'outside');
  await mkdir(outside);
  await writeFile(path.join(outside,'keep.txt'),'untouched');
  await symlink(outside,f.folder,process.platform==='win32'?'junction':'dir');
  f.wb.isDefault=true;
  await save(f.target.server,f.db);
  assert.equal((await f.purge()).skipped,2);
  assert.equal(await readFile(path.join(outside,'keep.txt'),'utf8'),'untouched');
  assert.deepEqual(await read(f.target.server),f.db);
});

test('a stale registration with no run and no directory requires a matching deterministic ID',async t=>{
  const f=await fixture(t);
  await rm(f.run,{recursive:true});
  f.wa.id='ws_wrong';
  await save(f.target.server,f.db);
  const r=await f.purge();
  assert.equal(r.skipped,1);
  assert.equal(r.removed,1);
  assert.deepEqual((await read(f.target.server)).workspaces,[f.normal,f.wa]);
});

test('another account registration protects a workspace even if the ledger is missing',async t=>{
  const f=await fixture(t);
  const file=path.join(f.dir,'users','B','config','server.json');
  await mkdir(path.dirname(file),{recursive:true});
  await save(file,{workspaces:[f.wa,f.wb]});
  await rm(f.target.ledger);
  const result=await f.purge();
  assert.equal(result.skipped,2);
  assert.equal(result.ok,false);
  assert.ok(await info(f.peer));
  assert.deepEqual(await read(f.target.server),f.db);
});

test('verification finds leftover authorization and ledger even after the folders disappear',async t=>{
  const f=await fixture(t);
  await rm(f.peer,{recursive:true});
  await rm(f.folder,{recursive:true});
  await save(f.target.server,{workspaces:[f.normal],authorizedRoots:[f.normal.path,f.folder]});
  f.config.outputDir=path.join(f.dir,'different','runs');
  const result=await f.purge({verifyOnly:true});
  assert.equal(result.ok,false);
  assert.equal(result.found,2);
  assert.deepEqual(await read(f.target.ledger),f.ledger);
});

test('broken configuration aborts without deleting anything or disclosing JSON contents',async t=>{
  const f=await fixture(t);
  await writeFile(f.target.server,'{"token":"not-for-output",oops}');
  await assert.rejects(f.purge(),err=>err.message.includes('无法解析') && !err.message.includes('not-for-output'));
  assert.ok(await info(f.folder));
  assert.deepEqual(await read(f.target.ledger),f.ledger);
});
