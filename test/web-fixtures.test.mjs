import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {prepareWebFixtures} from '../src/web-fixtures.mjs';

test('网页专项只提供四个合成页面，外部地址优先，探活和规划不占端口',async t=>{
  const prev=process.env.MW_EVAL_WEB_BASE_URL;
  delete process.env.MW_EVAL_WEB_BASE_URL;
  t.after(()=>{if(prev===undefined)delete process.env.MW_EVAL_WEB_BASE_URL;else process.env.MW_EVAL_WEB_BASE_URL=prev;});
  const datasetRoot=await mkdtemp(path.join(os.tmpdir(),'mw-web-'));
  t.after(()=>rm(datasetRoot,{recursive:true,force:true}));
  const cfg={datasetRoot,caseIds:['WB-WEB-01'],webFixtureDir:'.'};
  assert.equal(await prepareWebFixtures(cfg,'probe'),null);
  assert.equal(await prepareWebFixtures({...cfg,caseIds:['SES-01']},'run'),null);
  assert.equal(await prepareWebFixtures({...cfg,webBaseUrl:'http://localhost:4567'},'run'),null);
  await assert.rejects(prepareWebFixtures(cfg,'plan'),{code:'ENOENT'});
  const names=['guide','release','payment','refund'];
  for (const name of [...names,'private']) await writeFile(path.join(datasetRoot,name+'.html'),name);
  const service=await prepareWebFixtures(cfg,'run',{port:0});
  const port=Number(new URL(service.url).port);
  try {
    assert.deepEqual(await prepareWebFixtures(cfg,'plan',{port}),{url:service.url});
    await assert.rejects(prepareWebFixtures(cfg,'run',{port}),/已占用/);
    for(const name of names) {
      const r=await fetch(service.url+'/'+name+'.html');
      assert.equal(r.status,200);
      assert.equal(await r.text(),name);
    }
    for (const name of ['missing-404','private']) assert.equal((await fetch(service.url+'/'+name+'.html')).status,404);
    process.env.MW_EVAL_WEB_BASE_URL=service.url;
    assert.equal(await prepareWebFixtures(cfg,'run',{port}),null);
  } finally {await service.close();}
  await assert.rejects(fetch(service.url+'/guide.html'));
});
