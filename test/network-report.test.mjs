import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {networkReport,renderNetworkReport} from '../src/network-report.mjs';
import {createNetworkTimeline} from '../src/network-timeline.mjs';
async function setup(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'eval-net-report-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const tl=createNetworkTimeline({dir});
  const base={requestId:'145.33',timestamp:123,wallTime:Date.now()/1000,type:'Fetch'};
  tl.observe('Network.requestWillBeSent',{...base,request:{url:'http://127.0.0.1:59192/workspace/ws_demo/mobilecoder/permission/per_1/reply?secret=do-not-store',method:'POST'}});
  return {dir,tl,base};
}
test('report preserves service time, Chromium time and connection observations as separate fields',async t=>{
  const {dir,tl,base}=await setup(t);
  tl.observe('Network.responseReceived',{...base,timestamp:123.04,response:{status:200,connectionId:42,protocol:'http/1.1',
    timing:{requestTime:123.005,sendStart:20,sendEnd:21,receiveHeadersStart:34}}});
  tl.observe('Network.loadingFinished',{...base,timestamp:123.041});
  await new Promise(ok=>setTimeout(ok,51));
  const stats=await tl.close();
  const serverLog=path.join(dir,'server.ndjson');
  await fs.writeFile(serverLog,JSON.stringify({method:'POST',route:'/workspace/:id/mobilecoder/permission/:id/reply',
    workspaceId:'ws_demo',permissionId:'per_1',serverEndMs:base.wallTime*1000+38,status:200,durationMs:9})+'\n');
  const result=await networkReport(dir,stats,{serverLog});
  assert.equal(result.status,'complete');
  assert.equal(result.approvals[0].toSendMs,25);
  assert.equal(result.approvals[0].waitHeadersMs,13);
  assert.equal(result.approvals[0].serverDurationMs,9);
  assert.match(renderNetworkReport(result).join(' '),/per_1/);
  assert.doesNotMatch(await fs.readFile(path.join(dir,result.file),'utf8'),/do-not-store/);
});
test('cancellation and missing or oversized captures stay explicit without blocking a run',async t=>{
  const {dir,tl,base}=await setup(t);
  tl.observe('Network.loadingFailed',{...base,timestamp:126,errorText:'net::ERR_ABORTED',canceled:true});
  const stats=await tl.close();
  const result=await networkReport(dir,stats,{serverLog:path.join(dir,'absent')});
  assert.equal(result.status,'partial');
  assert.equal(result.approvals[0].status,'ERR_ABORTED');
  assert.equal(result.approvals[0].toSendMs,null);
  assert.equal(result.approvals[0].elapsedMs,3000);
  assert.equal((await networkReport(dir,stats,{limit:20})).status,'deferred');
  assert.equal(await networkReport(dir,null),null);
});
