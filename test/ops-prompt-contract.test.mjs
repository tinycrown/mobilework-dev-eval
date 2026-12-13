import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runCampaign} from '../src/campaign.mjs';
import {compareRuns} from '../src/perf-compare.mjs';

test('OPS-C03 discloses the required delivery filename once and keeps the reference private',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-output-contract-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=path.join(root,'catalog.jsonl');
  const c={case_id:'OPS-C03',source:'mobilework-v1.1',driver:'conversation',group:'mobilework-basic-15',
    input:{prompt:'输出fact_check.json和复盘。',files:[]},expected:{files:['fact_check.json','处置复盘.md'],oracle:{secret:813000}}};
  for(const explicit of [false,true]){
    if(explicit)c.input.prompt+='交付处置复盘.md';
    await writeFile(file,JSON.stringify(c)+'\n');
    const result=await runCampaign({clientRoot:root,datasetRoot:root,outputDir:path.join(root,'runs'),caseIds:[c.case_id],
      cdpUrl:'http://127.0.0.1:39428',logFiles:[]},{mode:'plan',log:()=>{}});
    assert.equal(result.exitCode,0);
    const text=result.rows[0].prompts[0];
    assert.equal(text.split('处置复盘.md').length,2);
    assert.doesNotMatch(text,/813000|secret/);
    assert.equal(Boolean(result.state.promptAdjustments),!explicit);
    const original=JSON.parse(await readFile(path.join(result.dir,'cases','OPS-C03','case.json'),'utf8'));
    assert.deepEqual(original,c);
  }
});

test('a changed prompt cannot claim a performance improvement over the original',()=>{
  const make=ms=>({status:'completed',selected:['OPS-C03'],cases:[{case_id:'OPS-C03',status:'completed',elapsedMs:ms}],
    counts:{flowCompleted:1},modelEfficiency:{overall:{totalTokens:ms}}});
  const a=make(500),b=make(200);
  b.promptAdjustments=['OPS-C03 指定处置复盘.md'];
  const diff=compareRuns(b,a);
  assert.equal(diff.comparable,false);
  assert.equal(diff.perCaseElapsed[0].direction,null);
  assert.equal(diff.modelEfficiency.totalTokens.delta,null);
});
