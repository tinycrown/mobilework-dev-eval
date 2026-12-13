import {test} from 'node:test';
import assert from 'node:assert/strict';
import {socketAnalysis,percentiles} from '../src/socket-analysis.mjs';

const cdp={method:'GET',route:'/workspaces',timestamp:70,sendTick:74.001,connectionId:12,
  requestId:'300.2',hop:0,toSendMs:4001,waitHeadersMs:10};
const log={kind:'request',k:1,start:70.01,source:221,method:cdp.method,route:cdp.route,sent:74,
  segments:[{socket:12,poolStart:70.1,stalledGroup:70.101,bound:73.99}]};

test('socket samples require one-to-one route, ID, socket and monotonic send matching',()=>{
  const {matched,groupLimit,longest,byRoute}=socketAnalysis([cdp],[log]);
  assert.equal(matched,1);
  assert.equal(groupLimit,1);
  assert.equal(longest.poolMs,3890);
  assert.equal(byRoute['GET /workspaces'].poolMs.p95,3890);
  for(const fields of [{connectionId:13},{sendTick:74.12},{sendTick:null},{method:'OPTIONS'},
    {route:'/workspace/:id/sessions'},{workspaceId:'ws_x'},{permissionId:'per_a'}])
    assert.equal(socketAnalysis([{...cdp,...fields}],[log]).matched,0);
  assert.equal(socketAnalysis([cdp],[log,{...log,source:222}]).matched,0);
  assert.equal(socketAnalysis([cdp,{...cdp,requestId:'2'}],[log]).matched,0);
});
test('missing, incomplete or dropped browser traces never imply zero wait',()=>{
  for(const data of [[],[log,{kind:'window',k:1,loss:true}],[{...log,loss:true}],
    [{...log,segments:[{socket:12,poolStart:70.1}]}]]){
    const s=socketAnalysis([cdp],data);
    assert.equal(s.matched,0);
    assert.equal(s.poolMs.p95,null);
  }
  assert.deepEqual(percentiles([null,undefined,NaN,0,1,5]),{count:3,p50:1,p95:5,max:5});
});
test('internal socket retries merge concurrent ranges, retain explicit reasons only',()=>{
  const segments=[{poolStart:70,bound:71},{poolStart:70.9,bound:71.3},{poolStart:73,bound:74,socket:12}];
  const a=socketAnalysis([cdp],[{...log,segments}]);
  assert.equal(a.poolMs.max,2300);
  assert.equal(a.groupLimit,0);
  assert.equal(a.globalLimit,0);
});
