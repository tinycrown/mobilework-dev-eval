import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import {runCampaign} from '../src/campaign.mjs';
import {lockClient} from '../src/lock.mjs';

async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-eval-campaign-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const datasetRoot=path.join(root,'selected');
  await mkdir(datasetRoot);
  await writeFile(path.join(datasetRoot,'catalog.jsonl'),JSON.stringify({case_id:'SES-02',group:'mobilework-basic-15',
    title:'续问',source:'mobilework-v1.1',driver:'conversation',
    input:{prompt:'测试柜编号是什么？只回编号。',files:[]},expected:{oracle:{answer:'BOX-281'}},trace:{join_keys:['operationId']}})+'\n');
  return {clientRoot:root,datasetRoot,outputDir:path.join(root,'evidence'),caseIds:['SES-02'],cdpUrl:'http://127.0.0.1:39427',
    logFiles:[],connectTimeoutMs:3000,loginTimeoutMs:3000};
}

test('connection failure saves a per-case diagnostic and releases the desktop for a later run',async t=>{
  const cfg=await fixture(t);
  const failures=[];
  for(let i=0;i<2;i++){
    const result=await runCampaign(cfg,{log:()=>{},connect:async()=>{throw Error('模拟无客户端');}});
    assert.equal(result.exitCode,2); assert.equal(result.rows[0].status,'blocked');
    assert.equal(result.rows[0].turns.length,0);
    const summary=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
    const detail=JSON.parse(await readFile(path.join(result.dir,summary.cases[0].result),'utf8'));
    assert.equal(detail.error.message,'模拟无客户端');assert.ok(summary.ended_at);
    assert.ok((await readFile(path.join(result.dir,'报告.md'),'utf8')).includes('模拟无客户端'));
    failures.push(result.dir);
  }
  assert.notEqual(...failures);
});

test('an alias for the same local debug port cannot start a competing batch',async()=>{
  const release=await lockClient('http://localhost:39425');
  try {await assert.rejects(lockClient('http://127.0.0.1:39425'));}finally{await release();}
});
