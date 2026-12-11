import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runSpecialMemory, scoreLedger, selectTarget } from '../src/special-memory.mjs';

test('ledger retains wrong, missing and old values as separate field evidence',()=>{
  const expected={version:'v3',budget:17,order:['a','b'],receipt:'OK'};
  const rows=scoreLedger('{"version":"v2","budget":"17","order":["b","a"]}',expected);
  assert.deepEqual(rows.map(r=>r.status),['wrong','wrong','correct','missing']);
});
test('model prose cannot pass ledger checks by quoting expected values',()=>{
  const expected={number:17};
  assert.equal(scoreLedger('The number is 17',expected)[0].status,'missing');
  assert.equal(scoreLedger('```json\n{"number":17}\n```',expected)[0].status,'correct');
});

test('target audit excludes auxiliary calls, foreign owners and uncorrelated loose text matches',()=>{
  const turn={sessionId:'ses_qa',messageID:'msg_qa'};
  const base={phase:'target',httpStatus:200,targetQuestionIncluded:true,exactTargetQuestion:true};
  const good={...base,sessionHeader:turn.sessionId,userMessageHeader:turn.messageID};
  const later={...base};
  assert.deepEqual(selectTarget([{...base,phase:'curation'},{...base,sessionHeader:'ses_other'},
    {...base,userMessageHeader:'msg_other'},{...base,targetQuestionIncluded:false},
    {...base,exactTargetQuestion:false},good,later],'target',turn),[good,later]);
});

test('a memory startup failure saves evidence and rejects the case as blocked with zero turns',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-memory-setup-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const connector=path.join(root,'evals','unified');
  await mkdir(connector,{recursive:true});
  await writeFile(path.join(connector,'engine-connection.mjs'),'export const redact = String;');
  await writeFile(path.join(root,'case.json'),'{}');
  const job={case_id:'MEM-01',folder:root};
  const row={status:'running',turns:[]};
  let saves=0;
  await assert.rejects(runSpecialMemory(job,row,{
    config:{clientRoot:root},product:{runtimeBindingError:'测试模型代理未发布'},
    signal:new AbortController().signal,save:async()=>{saves++;},
  }),{blocked:true,code:'MODEL_PROXY_RUNTIME_UNBOUND'});
  const evidence=JSON.parse(await readFile(path.join(root,'special-memory-evidence.json'),'utf8'));
  assert.equal(evidence.flowStatus,'blocked');
  assert.equal(evidence.phase,'setup');
  assert.equal(evidence.checks.at(-1).status,'unverified');
  assert.equal(row.turns.length,0);
  assert.ok(saves>0);
});
