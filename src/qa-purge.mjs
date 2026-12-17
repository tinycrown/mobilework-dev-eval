import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {open,readFile,readdir,realpath,rename,rm,unlink} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {info,requireOffline} from './qa-purge-target.mjs';
import {qaWorkspaceName} from './workspace-cleanup-prompt.mjs';

const stamp=/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-zA-Z0-9]{6}$/;
const caseName=/^[\w-]+$/;
const qaName=/^QA [\w-]+(?: B)? [a-f0-9]{8}$/i;
const leaves=['workspace','workspace-B'];
const same=(a,b)=>typeof a==='string' && path.isAbsolute(a) && path.relative(a,b)==='';
const key=file=>process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
const within=(root,file)=>{const rel=path.relative(root,file);return !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);};
const overlaps=(a,b)=>within(a,b)||within(b,a);
const digest=text=>createHash('sha256').update(text).digest('hex');
const expect=(ok,why)=>{if(!ok)throw Error(why);};

async function safePath(file) {
  const parts=[];
  for (let p=file; p!==path.dirname(p); p=path.dirname(p)) parts.push(p);
  let entry;
  for (const part of parts.reverse()) {
    entry=await info(part);
    if (!entry) return null;
    expect(!entry.isSymbolicLink(),'路径含链接或目录联接 '+part);
    if (part!==file) expect(entry.isDirectory(),'上级路径不是目录 '+part);
  }
  return entry;
}

async function document(file,optional=false) {
  const stat=await safePath(file);
  if (!stat && optional) return null;
  expect(stat?.isFile() && stat.nlink===1,'缺少独立的 JSON 文件 '+file);
  const bytes=await readFile(file);
  let data;
  try {data=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));}
  catch {throw Error('无法解析 JSON 文件 '+file);}
  return {file,bytes,data,mode:stat.mode & 0o777};
}

function location(folder,roots) {
  const home=path.dirname(folder);
  const cases=path.dirname(home);
  const run=path.dirname(cases);
  const root=path.dirname(run);
  const id=path.basename(home),leaf=path.basename(folder);
  expect(leaves.includes(leaf) && caseName.test(id) && path.basename(cases)==='cases' &&
    stamp.test(path.basename(run)) && (path.basename(root)==='runs'||roots.some(p=>same(p,root))),
    '路径不符合自测批次结构');
  return {folder,home,run,root,id,peer:leaf==='workspace-B'};
}

async function mountPoints() {
  if (process.platform!=='linux') return [];
  return (await readFile('/proc/self/mountinfo','utf8')).trim().split('\n')
    .map(line=>line.split(' ')[4].replace(/\\([0-7]{3})/g,(_,code)=>String.fromCharCode(parseInt(code,8))));
}

// Registration names alone cannot authorize a recursive removal. Check the
// recorded run, case, workspace identity and absolute path, including peers.
async function prove(loc,registered,runDoc,dir) {
  const {run,home,id,folder,peer}=loc;
  if (!runDoc && !dir && registered) {
    // A previous package may have been removed. There is no directory to
    // delete. Require the server's deterministic ID for this stale entry.
    expect(registered.id==='ws_'+digest(registered.path).slice(0,12) &&
      registered.name.startsWith('QA '+id+(peer?' B ':' ')) &&
      registered.name===qaWorkspaceName({case_id:id,run_id:registered.name.slice(-8)},peer),
      '残留登记的名称或路径 ID 不匹配');
    return {id:registered.id,name:registered.name};
  }
  const batch=runDoc?.data;
  expect(batch?.runId===path.basename(run) && same(batch.output,run) && batch.ended_at &&
    ['completed','stopped','failed','blocked'].includes(batch.status),'批次未结束或无法核验历史批次');
  const rowDoc=await document(path.join(home,'result.json'));
  const row=rowDoc.data;
  const matches=batch.cases.filter(c=>c.case_id===id);
  const workspaceId=peer?row.peerWorkspaceId:row.workspaceId;
  const created=peer?row.peerWorkspaceCreated:row.workspaceCreated;
  expect(matches.length===1 && row.case_id===id && matches[0].run_id===row.run_id &&
    /^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(row.run_id) && same(row.workspace,path.join(home,'workspace')) &&
    created===true && /^ws_[\w-]+$/.test(workspaceId) && !['running','planned'].includes(row.status),
    '用例回执不能证明该目录由自测创建');
  const name=qaWorkspaceName(row,peer);
  expect(!registered || (registered.name===name && registered.id===workspaceId),'工作区 ID 或名称与回执不一致');
  return {id:workspaceId,name,receipt:digest(rowDoc.bytes),batch:digest(runDoc.bytes)};
}

async function historyFolders(roots,loadRun,folders,skipped) {
  for (const root of roots) {
    if (!await safePath(root)) continue;
    for (const entry of await readdir(root,{withFileTypes:true})) {
      if (!stamp.test(entry.name) || !entry.isDirectory()) continue;
      const run=path.join(root,entry.name);
      let batch;
      try {batch=(await loadRun(run))?.data;}
      catch (error) {skipped.push({path:run,reason:error.message});continue;}
      if (!batch?.ended_at || !Array.isArray(batch.cases) || !same(batch.output,run)) continue;
      for (const item of batch.cases) {
        if (!caseName.test(item.case_id)) continue;
        const home=path.join(run,'cases',item.case_id);
        let result;
        try {result=await document(path.join(home,'result.json'),true);}
        catch (error) {skipped.push({path:home,reason:error.message});continue;}
        for (const [i,leaf] of leaves.entries()) {
          const row=result?.data;
          if (!(i?row?.peerWorkspaceCreated:row?.workspaceCreated)) continue;
          const folder=path.join(home,leaf);
          if(!folders.has(key(folder))) folders.set(key(folder),folder);
        }
      }
    }
  }
}

// Even an old run with a valid receipt must not delete a folder that has
// since been registered by a different account.
async function foreignFolders(target) {
  const paths=[];
  const users=path.join(target.root,'users');
  for (const user of await readdir(users,{withFileTypes:true})) {
    if (!user.isDirectory()) continue;
    const file=path.join(users,user.name,'config','server.json');
    if (same(file,target.server)) continue;
    const other=await document(file,true);
    if (!other) continue;
    for (const w of other.data.workspaces??[]) {
      if (w.workspaceType!=='remote' && w.path) paths.push(path.resolve(path.dirname(file),w.path));
    }
  }
  return paths;
}

async function planPurge(target,roots) {
  const server=await document(target.server);
  const ledger=await document(target.ledger,true);
  const entries=server.data.workspaces;
  const authorized=server.data.authorizedRoots??[];
  const owners=ledger?.data.entries??[];
  expect(Array.isArray(entries) && Array.isArray(authorized) && authorized.every(v=>typeof v==='string') &&
    entries.every(w=>w && typeof w.path==='string') &&
    (!ledger || (ledger.data.version===1 && Array.isArray(ledger.data.entries) && owners.every(o=>path.isAbsolute(o.path)))),
    '工作区配置或属主账本格式异常');
  const absolute=p=>path.resolve(path.dirname(target.server),p);
  const folders=new Map(), runs=new Map(), items=[], skipped=[];
  const loadRun=run=>{
    if (!runs.has(run)) runs.set(run,document(path.join(run,'run.json'),true));
    return runs.get(run);
  };
  for (const w of entries) {
    if (!qaName.test(w.name) || w.workspaceType!=='local' || w.isDefault || w.automationKey) continue;
    if (!path.isAbsolute(w.path)) {skipped.push({path:w.path,reason:'非绝对路径'});continue;}
    folders.set(key(w.path),path.resolve(w.path));
  }
  // An earlier unregister can leave only the authorization or owner record.
  // Look at exact workspace paths only, never enumerate a broad grant.
  for (const folder of [...authorized.map(absolute),...owners.filter(o=>o.ownerAccountId===target.account).map(o=>o.path)]) {
    if (leaves.includes(path.basename(folder)) && path.basename(path.dirname(path.dirname(folder)))==='cases') {
      folders.set(key(folder),path.resolve(folder));
    }
  }
  await historyFolders(roots,loadRun,folders,skipped);
  const foreign=await foreignFolders(target);
  const mounts=await mountPoints();
  for (const folder of folders.values()) {
    try {
      const matches=entries.filter(w=>same(absolute(w.path),folder));
      const registered=matches[0];
      const claims=owners.filter(o=>same(o.path,folder));
      const grants=authorized.filter(p=>same(absolute(p),folder));
      const dir=await safePath(folder);
      if (!dir && !registered && !claims.length && !grants.length) continue;
      const loc=location(folder,roots);
      expect(!foreign.some(p=>overlaps(p,folder)),'目录与其他账号登记重叠');
      expect(!dir || (dir.isDirectory() && dir.dev===(await info(loc.home)).dev &&
        !mounts.some(m=>within(folder,m))),'工作区不是普通目录或含挂载点');
      expect(!within(folder,target.root) && !within(folder,process.cwd()),'目标目录包含客户端配置或当前执行目录');
      expect(matches.length<=1 && (!registered || (registered.workspaceType==='local' &&
        !registered.isDefault && !registered.automationKey && qaName.test(registered.name))),
        '工作区重复、受保护或不属于 QA');
      const identity=await prove(loc,registered,await loadRun(loc.run),dir);
      expect(!entries.some(w=>w!==registered && (w.id===identity.id ||
        overlaps(absolute(w.path),folder) || (w.directory && overlaps(absolute(w.directory),folder)))),
        '目录与其他登记冲突');
      expect(!authorized.some(p=>within(folder,absolute(p)) && !same(absolute(p),folder)),
        '工作区内有其他授权目录');
      expect(owners.every(o=>(!overlaps(o.path,folder) && o.workspaceId!==identity.id) || (same(o.path,folder) &&
        o.ownerAccountId===target.account && (!o.workspaceId || o.workspaceId===identity.id))),
        '目录与其他属主或登记冲突');
      items.push({...identity,folder,dir:dir?[dir.dev,dir.ino,dir.mtimeMs]:null,
        registered:!!registered,hidden:registered?.deleted===true,grants:grants.length,claims:claims.length});
    } catch (error) {
      skipped.push({path:folder,reason:error.message});
    }
  }
  const selected=new Set(items.map(item=>key(item.folder)));
  const next={...server.data,workspaces:entries.filter(w=>!selected.has(key(absolute(w.path))))};
  if (server.data.authorizedRoots) next.authorizedRoots=authorized.filter(p=>!selected.has(key(absolute(p))));
  const nextLedger=ledger && {...ledger.data,entries:owners.filter(o=>!selected.has(key(o.path)))};
  return {server,ledger,items,skipped,next,nextLedger};
}

// Compare every retained field, including credentials and non-QA registrations.
// Keep the old bytes only in memory. Never copy server secrets to test reports.
async function replaceJson(doc,data) {
  const temp=doc.file+'.'+randomUUID()+'.tmp';
  const bytes=Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data,null,2)+'\n');
  const handle=await open(temp,'wx',doc.mode & 0o600);
  try {
    try {await handle.writeFile(bytes);await handle.sync();} finally {await handle.close();}
    const before=await document(doc.file);
    expect(before.bytes.equals(doc.bytes),'配置被其他进程修改，已停止 '+doc.file);
    await rename(temp,doc.file);
  } finally {await unlink(temp).catch(error=>{if(error.code!=='ENOENT')throw error;});}
  return {...doc,bytes};
}

async function checkJson(plan) {
  const config=await document(plan.server.file);
  const ledger=await document(plan.target.ledger,true);
  expect(isDeepStrictEqual(config.data,plan.next),'server.json 复查失败，登记、授权或其他字段与预期不一致');
  expect(isDeepStrictEqual(ledger?.data??null,plan.nextLedger),'属主账本复查失败');
}

async function commit(plan) {
  const changed=[];
  try {
    for (const [doc,next] of [[plan.server,plan.next],[plan.ledger,plan.nextLedger]]) {
      if (doc && !isDeepStrictEqual(doc.data,next)) {
        changed.push([await replaceJson(doc,next),doc.bytes]);
      }
    }
    await checkJson(plan);
  } catch (error) {
    const errors=[error.message];
    for (const [doc,bytes] of changed.reverse()) {
      try {await replaceJson(doc,bytes);} catch (restore) {errors.push('回滚失败 '+restore.message);}
    }
    throw Error(errors.join(' / '));
  }
}

// Batch logs, reports and per-case evidence live alongside the workspace.
async function evidence(items) {
  const dirs=new Set();
  for (const item of items) {
    const home=path.dirname(item.folder);
    dirs.add(home);
    dirs.add(path.dirname(path.dirname(home)));
  }
  const files=new Map();
  for (const dir of dirs) {
    if (!await safePath(dir)) continue;
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      if (!entry.isFile()) continue;
      const file=path.join(dir,entry.name);
      const s=await info(file);
      files.set(file,[s.dev,s.ino,s.size,s.mtimeMs]);
    }
  }
  return files;
}

export async function purgeQaWorkspaces(config,target,{
  dryRun=false,verifyOnly=false,runsDirs=[],confirm=async()=>false,log=console.log,
}={}) {
  const roots=[...new Set([config.outputDir,...runsDirs].map(p=>path.resolve(p)))];
  const scan=async()=>({...await planPurge(target,roots),target});
  const plan=await scan();
  const {items,skipped}=plan;
  log('核验配置 '+target.server);
  log('历史 QA 工作区 '+items.length+' 个，登记 '+items.filter(i=>i.registered).length+
    ' 个（含已隐藏 '+items.filter(i=>i.hidden).length+' 个），磁盘目录 '+items.filter(i=>i.dir).length+
    ' 个，授权 '+items.reduce((s,i)=>s+i.grants,0)+' 条，属主 '+items.reduce((s,i)=>s+i.claims,0)+' 条。');
  for (const i of items) log('  '+i.name+' '+i.id+' '+i.folder);
  for (const i of skipped) log('保护并跳过 '+i.path+'（'+i.reason+'）');
  const result={found:items.length,skipped:skipped.length,removed:0,failed:0};
  if (dryRun || verifyOnly || !items.length) {
    if (dryRun) log('仅预览，不修改配置和目录。');
    else if (items.length || skipped.length) log('仍有残留或无法核验的项目。');
    else log('复查通过，所选范围内未发现历史 QA 登记、授权、属主或工作区目录。');
    return {...result,ok:dryRun || (!items.length && !skipped.length)};
  }
  await requireOffline(config,target);
  if (!await confirm('将永久删除上述 QA 登记与工作区目录（含输入及产物），保留目录外的测试日志和报告。确认执行？[y/N] ')) {
    log('已取消，未做任何修改。');
    return {...result,ok:false};
  }
  const logs=await evidence(items);
  const fresh=await scan();
  expect(isDeepStrictEqual(plan,fresh),'确认期间工作区、回执或配置发生变化，请重新预览');
  await requireOffline(config,target);
  await commit(plan);
  log('已重新读取 server.json 和属主账本，登记与授权核验通过。');
  for (const item of items) {
    try {
      if (item.dir) {
        const s=await safePath(item.folder);
        expect(s?.isDirectory() && isDeepStrictEqual([s.dev,s.ino,s.mtimeMs],item.dir) &&
          same(await realpath(item.folder),item.folder),'目录已变化');
        await rm(item.folder,{recursive:true,force:false,maxRetries:2});
      }
      expect(!await info(item.folder),'工作区目录仍存在');
      result.removed++;
    } catch (error) {
      result.failed++;
      log('目录未清理 '+item.folder+'（'+error.message+'）');
      log('修复占用或权限后，重试时附加 --runs-dir "'+location(item.folder,roots).root+'"');
    }
  }
  await checkJson(plan);
  expect(isDeepStrictEqual(await evidence(items),logs),'检测到批次日志、报告或用例证据发生变化');
  log('本次选中项在 server.json 的登记、同路径授权和属主残留均为 0，目录未确认清除 '+
    result.failed+' 个。保留其他登记 '+plan.next.workspaces.length+' 个。');
  log('清理后复查完成，配置与预期一致，已清理 '+result.removed+' 个，失败 '+result.failed+
    ' 个，跳过 '+result.skipped+' 个，保留日志、报告及用例文件 '+logs.size+' 个。');
  return {...result,ok:!result.failed && !result.skipped};
}
