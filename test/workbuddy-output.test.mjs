import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { observeWorkBuddyOutput } from '../src/workbuddy-output.mjs';
import { gradeCase } from '../src/grade.mjs';
import { writeReport } from '../src/report.mjs';

const dir='2026-12-12-14-21-50';
async function fixture(t) {
  const folder=await mkdtemp(path.join(tmpdir(),'mw-output-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const workspace=path.join(folder,'workspace');
  const file=path.join(workspace,dir,'final_answer.md');
  const direct=path.join(workspace,'final_answer.md');
  const map=async sessions=>writeFile(path.join(workspace,'.mobilework-sessions.json'),JSON.stringify({version:1,sessions}));
  await mkdir(path.dirname(file),{recursive:true});
  await map({ses_test:dir});
  const job={case_id:'WB-OFFICE-api-usage-explain-cli-l3-001',run_id:'run',workbuddy_fixture:{},folder,
    workspace,inputs:[],prompts:['test'],expected:{submission_mode:'final_response',files:['final_answer.md']}};
  const write={name:'write',callId:'call',status:'completed',owner_sessionId:'ses_test',owner_messageID:'msg_test',
    input:{filePath:file}};
  const row={case_id:job.case_id,run_id:'run',status:'completed',workspace,workbuddy_grade:{status:'partial',rule_score:0.1639},
    turns:[{sessionId:'ses_test',messageID:'msg_test',status:'completed',tools:[write]}]};
  return {job,row,write,workspace,file,direct,map,observe:()=>observeWorkBuddyOutput(job,row)};
}

test('the official path takes precedence and no unrelated file is searched',async t=>{
  const f=await fixture(t);
  await writeFile(path.join(f.workspace,'other.md'),'outside');
  assert.equal((await f.observe()).code,'WB_OUTPUT_MISSING');
  await writeFile(f.file,'session');
  await writeFile(f.direct,'root');
  assert.equal((await f.observe()).code,'WB_OUTPUT_AT_ROOT');
  f.job.expected.submission_mode='workspace_state';
  assert.equal(await f.observe(),undefined);
});

test('session-only answer is reported with digest without moving files or overriding official results',async t=>{
  const f=await fixture(t);
  await writeFile(f.file,'private text');
  const original=structuredClone(f.row.workbuddy_grade);
  f.row.grading=await gradeCase(f.job,f.row);
  assert.equal(f.row.grading.business,'unverified');
  const [item]=f.row.grading.observations;
  assert.equal(item.code,'WB_OUTPUT_IN_SESSION');
  assert.equal(item.relativePath,dir+'/final_answer.md');
  assert.match(item.sha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(f.row.workbuddy_grade,original);
  await assert.rejects(readFile(f.direct),{code:'ENOENT'});
  assert.equal(await readFile(f.file,'utf8'),'private text');
  const networkHealth={totalRequests:6,errAbortedCount:3,errAbortedAfterPrompt204Count:2,
    workspaceList:{get:3,count:2,sampleCount:2,p95Ms:2700,maxMs:2700}};
  const summary=await writeReport(f.job.folder,{capture:{networkHealth}},[f.row]);
  assert.deepEqual(summary.cases[0].observations,[item]);
  const report=await readFile(path.join(f.job.folder,'报告.md'),'utf8');
  assert.match(report,/WB_OUTPUT_IN_SESSION/);
  assert.match(report,/3 次 ERR_ABORTED 中，有 2 次/);
  assert.match(report,/GET \/workspaces 3 次，取得 2 条/);
  assert.doesNotMatch(report,/private text/);
});

test('session mapping and tool receipts cannot be borrowed from a different turn or ambiguous path',async t=>{
  const f=await fixture(t);
  await writeFile(f.file,'text');
  for(const sessions of [{ses_test:'../escape'},{ses_other:dir},{ses_test:dir,ses_other:dir}]) {
    await f.map(sessions);
    assert.equal((await f.observe()).status,'unverified');
  }
  await f.map({ses_test:dir});
  f.write.owner_messageID='msg_old';
  assert.equal((await f.observe()).status,'unverified');
  f.write.owner_messageID='msg_test';
  f.write.name='result_file';
  f.write.input={output_paths:['final_answer.md']};
  assert.equal((await f.observe()).status,'unverified');
  f.write.input.output_paths.push(f.file);
  assert.equal((await f.observe()).code,'WB_OUTPUT_IN_SESSION');
  f.row.run_id='old';
  assert.equal((await f.observe()).status,'unverified');
});

test('a session directory link cannot redirect a lookup outside the test workspace',async t=>{
  const f=await fixture(t);
  const alternate=path.join(f.job.folder,'other');
  await mkdir(alternate);
  await writeFile(path.join(alternate,'final_answer.md'),'unrelated');
  const otherDir='2026-12-12-14-21-51';
  await f.map({ses_test:otherDir});
  await symlink(alternate,path.join(f.workspace,otherDir),process.platform==='win32'?'junction':'dir');
  f.write.input.filePath=path.join(f.workspace,otherDir,'final_answer.md');
  assert.equal((await f.observe()).status,'unverified');
});
