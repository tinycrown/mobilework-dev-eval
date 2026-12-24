import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,writeFile,mkdir,readFile,symlink,rm} from 'node:fs/promises';
import {checkSchedule,checkReplyJSON,scriptCalls,structuredChecks} from '../src/structured-grading.mjs';
import {gradeCase,passesStrictCase} from '../src/grade.mjs';
import {findArtifact,snapshotDeliveries} from '../src/delivery-evidence.mjs';
import {createNetworkObserver,reconcileCapturedPromptReceipts} from '../src/dev-observation.mjs';
import {findRoundReceipts} from '../src/submission-receipt.mjs';
import {protocolAction} from '../src/protocol-prompts.mjs';
import {rescore} from '../scripts/rescore.mjs';
import {inventory} from '../src/dev-turn.mjs';
import {sha256File} from '../src/hash.mjs';
import {replayBinding} from '../src/runtime-tools.mjs';

const all=checks=>checks.every(c=>c.status==='passed');
const put=(file,data)=>writeFile(file,JSON.stringify(data));
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-rescore-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const folder=path.join(root,'batch','cases','ART-01'),workspace=path.join(folder,'workspace');
  const output_dir=path.join(workspace,'output');
  await mkdir(output_dir,{recursive:true});
  const job={folder,workspace,output_dir,run_id:'r',case_id:'ART-01',generic_driver:'conversation',
    prompts:['write'],expected:{oracle:{output:'summary.md',contains:['target']}},inputs:[],attachments:[]};
  const turn={sessionId:'ses_test',messageID:'msg_user',status:'completed',tools:[],outputs:[]};
  const row={run_id:'r',case_id:'ART-01',status:'completed',turns:[turn],workspace,workspaceId:'ws_test'};
  return {root,folder,job,workspace,output_dir,turn,row};
}
function delivered(turn,source){
  return {callId:'c1',name:'result_file',status:'completed',owner_sessionId:turn.sessionId,owner_messageID:turn.messageID,
    output:JSON.stringify({ok:true,files:[{deliveryMode:'source',source}]})};
}

test('a timestamp path requires a unique successful receipt bound to the exact user turn and full relative name',async t=>{
  const {job,turn,workspace}=await fixture(t);
  const dir=path.join(workspace,'2026-12-22-10-00-00');
  await mkdir(dir);
  const name='summary.md',file=path.join(dir,name);
  await writeFile(file,'some valid content for target');
  const get=()=>findArtifact(job,[turn],name);
  assert.equal(await get(),null);
  const valid=delivered(turn,file);
  for(const wrong of [{owner_sessionId:'other'},{owner_messageID:'other'},{status:'error'},
    {output:'{}'},delivered(turn,path.join(dir,'wrong',name)),delivered(turn,path.join(workspace,'..',name))]){
    turn.tools=[{...valid,...wrong}];
    assert.equal(await get(),null);
  }
  turn.tools=[valid,valid];
  turn.deliveries=await snapshotDeliveries(job,turn);
  assert.equal((await get()).via.sha256,await sha256File(file));
  assert.equal(await findArtifact(job,[turn],'other/summary.md'),null);
  assert.equal(await findArtifact({...job,prompt_adjustment:'明确协议题文件基准目录'},[turn],name),null);
  turn.tools.push(delivered(turn,path.join(workspace,'2026-12-22-11-00-00',name)));
  assert.equal(await get(),null);
  turn.tools.pop();
  await writeFile(file,'changed after settlement');
  assert.equal(await get(),null);
});

test('workspace junctions and traversal cannot substitute a graded file',async t=>{
  const {job,workspace,root}=await fixture(t);
  await writeFile(path.join(root,'outside.txt'),'x');
  await symlink(root,path.join(workspace,'linked'),process.platform==='win32'?'junction':'dir');
  for(const s of ['../outside.txt','linked/outside.txt','linked\\outside.txt','C:\\temp\\out'])
    assert.equal(await findArtifact(job,[],s),null);
});

test('reply JSON uses actual types and unordered sets while preserving exact transport format',()=>{
  const ref={remaining_cny:null,source_ids:['x','y'],missing_fields:['paid']};
  assert.ok(all(checkReplyJSON(JSON.stringify({...ref,source_ids:['y','x']}),ref)));
  for(const r of [{remaining_cny:'null'},{source_ids:['x','x']},{foo:1},{missing_fields:[]}]){
    assert.ok(!all(checkReplyJSON(JSON.stringify({...ref,...r}),ref)));
  }
  const blocked=checkReplyJSON('\x60\x60\x60json\n'+JSON.stringify(ref)+'\n\x60\x60\x60',ref);
  assert.deepEqual(blocked.map(x=>x.status),['failed','passed']);
});

test('schedule verifies dependencies, overlap, task durations and finish, not stray numbers',()=>{
  const rules={makespan:6,duration:{A:3,B:5,F:1},predecessors:{A:[],B:[],F:['A','B']}};
  const schedule=[{task:'A',start:0,end:3,worker:1},{task:'B',start:0,end:5,worker:2},{task:'F',start:5,end:6,worker:1}];
  const grade=s=>all(checkSchedule(JSON.stringify({makespan:6,schedule:s,proof:'1 3 5 6'}),rules));
  assert.equal(grade(schedule),true);
  for(const [i,delta] of [[0,{end:2}],[0,{start:3,end:6}],[0,{worker:2}],[2,{task:'A'}],[2,{worker:3}]])
    assert.equal(grade(schedule.map((x,j)=>i===j?{...x,...delta}:x)),false);
});

test('payment counts require actual rows, four numeric amounts and a reconciled sum',async t=>{
  const {job,output_dir}=await fixture(t);
  const file=path.join(output_dir,'contract.json');
  Object.assign(job,{case_id:'OPS-C05',expected:{oracle:{gross_total:10,payment_count:4}}});
  for(const amounts of [[1,2,3,4],[5,5],[1,2,3,'4'],[1,2,3,5]]){
    await put(file,{gross_total:10,payment_count:4,payments:amounts.map(amount=>({amount,trigger:'非空'}))});
    const checks=await structuredChecks(job,'',new Map([['contract.json',file]]),[]);
    assert.equal(all(checks),amounts.at(-1)===4);
  }
});

test('a real script call must point at the exact file and return success',()=>{
  const file=path.resolve('test dir','report.py');
  const ok={name:'bash',status:'completed',callId:'r',exitCode:0,input:{command:'python "'+file+'"'}};
  assert.deepEqual(scriptCalls([ok],file),['r']);
  assert.deepEqual(scriptCalls([{...ok,exitCode:1},{...ok,status:'error'},
    {...ok,input:{command:'echo python "'+file+'"'}},{...ok,input:{command:'python report.py'}}],file),[]);
});

test('a 204 can gain a validated extra header before or after loadingFailed, never from conflicts or redirects',()=>{
  for(const order of ['before','after','missing','conflict','redirect']){
    const net=createNetworkObserver(()=>{}),workspaceId='ws_test',reqId='7',origin='http://localhost:3456';
    const turn={sessionId:'ses_test',messageID:'msg_user',submitted_at:1,submit_request_id:reqId};
    const row={turns:[turn],workspaceId,workspace_network:[]};
    const url=origin+'/workspace/ws_test/mobilecoder/session/ses_test/prompt_async';
    net.scope(origin,[workspaceId],row.workspace_network);
    const send=(m,p)=>net.observe('Network.'+m,{requestId:reqId,...p});
    const operationId='op_'+'a'.repeat(64);
    const extra=()=>send('responseReceivedExtraInfo',{statusCode:204,headers:{'X-MW-Operation-Id':operationId,Authorization:'private'}});
    send('requestWillBeSent',{request:{method:'POST',url,postData:JSON.stringify({messageID:turn.messageID})},
      wallTime:1,timestamp:10,redirectResponse:order==='redirect'?{}:undefined});
    if(order==='before')extra();
    send('responseReceived',{timestamp:10.1,response:{status:204,url,headers:order==='conflict'?{'x-mw-operation-id':'op_'+'b'.repeat(64)}:{}}});
    send('loadingFailed',{errorText:'net::ERR_ABORTED'});
    if(order!=='before'&&order!=='missing')extra();
    reconcileCapturedPromptReceipts(row);
    assert.equal(!!findRoundReceipts(row,1),order==='before'||order==='after');
    assert.equal(JSON.stringify(row).includes('private'),false);
  }
});

test('misdirected automated question never counts as a cancelled tool or a product failure',async t=>{
  const {job,row,turn}=await fixture(t);
  job.case_id=row.case_id='WB-QUESTION-02';
  job.generic_driver='protocol';
  job.expected={calls:[{tool:'question',status:'error',match:'cancel'}]};
  turn.tools=[{name:'question',callId:'q',status:'completed'}];
  turn.question_events=[{callID:'q',first_option:{status:'confirmed',submitted_at:5}}];
  row.grading=await gradeCase(job,row);
  assert.equal(row.grading.business,'unverified');
  assert.equal(passesStrictCase(row),false);
  turn.question_events=[];
  assert.equal((await gradeCase(job,row)).business,'failed');
});

test('fixed prompts only replace the exact legacy task',()=>{
  const c={case_id:'WB-PATCH-01',source:'mobilework-workbuddy-derived',driver:'protocol'};
  const text='用补丁应用单行变更，保持相邻的配置不变。';
  assert.match(protocolAction(c,text),/apply_patch.*required=true/);
  assert.equal(protocolAction(c,'custom'),'custom');
  assert.equal(protocolAction({...c,source:'other'},text),text);
});

test('a later successful check cannot stand in for the timeout call',async t=>{
  const {job,row,turn}=await fixture(t);
  job.case_id=row.case_id='WB-BASH-03';
  job.generic_driver='protocol';
  job.expected={calls:[{tool:'bash',status:'completed',exitCode:null,match:'timeout'}],absent:['late.txt']};
  turn.tools=[{callId:'a',name:'bash',status:'error',exitCode:1,error:'timeout',input:{timeout:1000,command:'sleep 2; echo test > late.txt'}},
    {callId:'b',name:'bash',status:'completed',exitCode:null,output:'timeout'}];
  const grade=await gradeCase(job,row);
  assert.equal(grade.business,'failed');
  assert.equal(grade.checks.find(c=>c.label.includes('超时目标')).detail.callId,'a');
  Object.assign(turn.tools[0],{status:'completed',exitCode:null,output:'timeout'});
  assert.equal((await gradeCase(job,row)).business,'passed');
});

test('offline fixture resolves only a declared package in this client source tree',async t=>{
  const {root,folder}=await fixture(t);
  const app=path.join(root,'apps/app'),pkg=path.join(root,'packages/host-platform');
  await mkdir(app,{recursive:true});await mkdir(pkg,{recursive:true});
  await put(path.join(app,'package.json'),{dependencies:{'@mobilework/host-platform':'workspace:*'}});
  await put(path.join(pkg,'package.json'),{name:'@mobilework/host-platform',exports:{'./ui/*':'./src/ui/*.tsx','./bad':'./../outside'}});
  const binding=await replayBinding(root,folder);
  const {paths}=JSON.parse(await readFile(binding.config,'utf8')).compilerOptions;
  assert.equal(paths['@mobilework/host-platform/bad'],undefined);
  assert.equal(paths['@mobilework/host-platform/ui/*'][0],path.join(pkg,'src/ui/*.tsx').replaceAll('\\','/'));
  assert.equal(path.dirname(binding.config),folder);
  await mkdir(path.join(app,'node_modules/@mobilework/host-platform'),{recursive:true});
  await put(path.join(app,'node_modules/@mobilework/host-platform/package.json'),{});
  assert.deepEqual((await replayBinding(root,folder)).sourcePackages,[]);
});

test('offline replay leaves inputs unchanged, fails closed on changed bytes, and refuses to overwrite prior reports',async t=>{
  const {job,row,turn,folder,output_dir,root}=await fixture(t);
  const result=path.join(folder,'result.json'),index=path.resolve(folder,'../..','run.json');
  const out=path.join(root,'audit');
  const file=path.join(output_dir,'summary.md');
  await writeFile(file,'a long markdown target');
  turn.outputs=await inventory(output_dir,'summary.md');
  assert.deepEqual(turn.outputs,await inventory(output_dir,{'summary.md':{}}));
  await put(result,row);
  await put(path.join(folder,'job.json'),job);
  await put(index,{cases:[{case_id:job.case_id,result:'cases/ART-01/result.json',status:'completed',business:'failed'}]});
  const saved=await readFile(result,'utf8');
  assert.equal((await rescore(index,out)).after.passed,1);
  assert.equal(await readFile(result,'utf8'),saved);
  await assert.rejects(rescore(index,out),{code:'EEXIST'});
  await writeFile(file,'another markdown target');
  const bad=await rescore(index,out+'-changed');
  assert.equal(bad.after.unverified,1);
  assert.equal(bad.hashMismatch,1);
});
