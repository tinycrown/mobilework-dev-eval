import test from 'node:test';
import assert from 'node:assert/strict';
import {auditCleanupStreams} from '../src/cleanup-sse.mjs';

const req={kind:'request',timestamp:1,wallTime:101,workspaceId:'ws_a',requestId:'1',hop:0,originKey:'origin-1',
  route:'/workspace/:id/mobilecoder/event',method:'GET'};
const res={...req,kind:'response',timestamp:1.2,wallTime:101.2,connectionId:19,protocol:'http/1.1',httpStatus:200};
const end={...req,kind:'failed',timestamp:3,wallTime:103};
const bound={workspaceId:'ws_a',socket:19,bound:1.1,release:3.1,source:25};
function audit(events,bindings=[],loss=false,gap=false) {
  const entry={verifiedAt:102110,receipts:[{id:'ws_a',status:'removed',deleteStartedAt:102000},
    {id:'ws_b',status:'protected'}]};
  auditCleanupStreams([entry],events,{meta:{status:loss?'incomplete':'complete',start:99000,end:105000},bindings},105000,gap);
  assert.equal(entry.sse.length,1);
  return entry.sse[0];
}

test('registration, request termination and socket release are independent signals',()=>{
  const r=audit([req,res,end],[bound]);
  assert.equal(r.state,'released');
  assert.equal(r.streams[0].releaseFromDeleteMs,1100);
  assert.deepEqual([r.before,r.after,r.atStop],[1,1,0]);
  assert.equal(audit([req,res,end],[]).state,'unknown');
  assert.equal(audit([req,res,end],[{...bound,release:null,stillBound:true}]).state,'unknown');
  assert.equal(audit([req,res],[{...bound,release:null,stillBound:true}]).state,'held-at-stop');
  assert.equal(audit([req,res,end],[bound],true).state,'unknown');
  assert.equal(audit([req,res,end],[bound],false,true).state,'unknown');
});

test('no fabricated release from another workspace, preflight, HTTP error, ambiguous reuse or a stream closed before DELETE',()=>{
  for (const b of [[{...bound,workspaceId:'ws_b'}],[bound,bound],[{...bound,bound:0.3}],[{...bound,socket:11}]])
    assert.equal(audit([req,res,end],b).state,'unknown');
  assert.equal(audit([req,{...res,httpStatus:403},end],[bound]).streams.length,0);
  assert.equal(audit([req,{...res,method:'OPTIONS'},end],[bound]).streams.length,0);
  assert.equal(audit([req,res,{...end,wallTime:101.6,timestamp:1.6}],[{...bound,release:1.62}]).previous,1);
  assert.equal(audit([]).state,'unknown');
});

test('a new GET after cleanup keeps the workspace visible in occupancy diagnostics',()=>{
  const r=audit([req,res,end,{...req,requestId:'2',timestamp:4,wallTime:104},
    {...res,requestId:'2',timestamp:4.2,wallTime:104.2}],
    [bound,{...bound,bound:4.1,source:26,release:null,stillBound:true}]);
  assert.equal(r.state,'held-at-stop');
  assert.deepEqual([r.reopened,r.atStop],[1,1]);
});

test('a budget release before DELETE is evidenced separately and never inferred from a CDP cancellation',()=>{
  const earlyEnd={...end,wallTime:101.6,timestamp:1.6};
  const prior={...bound,release:1.62};
  const events=[req,res,earlyEnd];
  const r=audit(events,[prior]);
  assert.equal(r.state,'released-before-cleanup');
  assert.deepEqual([r.before,r.after,r.atStop,r.previous,r.streams.length],[0,0,0,1,0]);
  assert.equal(r.previousStreams[0].connectionId,19);
  assert.equal(r.previousStreams[0].releaseBeforeDeleteMs,380);
  assert.equal(r.previousStreams[0].releaseFromDeleteMs,undefined);
  assert.equal(audit(events,[]).state,'unknown');
  assert.equal(audit(events,[prior,prior]).state,'unknown');
  assert.equal(audit(events,[prior],true).state,'unknown');
  assert.equal(audit(events,[prior],false,true).state,'unknown');
  assert.equal(audit([req,res],[prior]).state,'unknown');
  assert.equal(audit([req,res,end],[prior]).state,'released-before-cleanup');
  assert.equal(audit(events,[bound]).state,'released');
});

test('a suspended stream may resume on another socket before or after cleanup',()=>{
  const prior={...bound,release:1.62};
  const next={...bound,socket:20,bound:1.8,source:26};
  const events=[req,res,{...end,wallTime:101.6,timestamp:1.6},
    {...req,requestId:'2',timestamp:1.7,wallTime:101.7},
    {...res,requestId:'2',connectionId:20,timestamp:1.9,wallTime:101.9}];
  assert.equal(audit(events,[prior,{...next,release:null,stillBound:true}]).state,'held-at-stop');
  events.push({...end,requestId:'2'});
  const r=audit(events,[prior,next]);
  assert.deepEqual([r.state,r.previous,r.streams[0].connectionId,r.streams[0].releaseFromDeleteMs],['released',1,20,1100]);
  assert.equal(audit(events,[next]).state,'unknown');
});

test('release 59551dd20b replay separates CDP cancellation from each SOCKET_IN_USE end',()=>{
  // 2026-12-18 FIL-02 / FIL-01. Retain the two clock domains but no original workspace or session IDs.
  const rows=[],bindings=[],receipts=[];
  for (const [workspaceId,requestId,connectionId,requestAt,start,responseAt,received,boundAt,endAt,failed,release,del] of [
    ['ws_b','b',3472,23420.860861,1797583641.357841,23425.265195,1797583645.7621748,23425.25653,
      23452.946171,1797583673.443151,23452.946343,1797583673434],
    ['ws_a','a',1810,23392.531729,1797583613.028707,23392.557545,1797583613.054523,23392.547019,
      23453.03528,1797583673.532258,23453.035465,1797583673467],
  ]) {
    const ids={workspaceId,requestId};
    rows.push({...req,...ids,wallTime:start,timestamp:requestAt},
      {...res,...ids,connectionId,wallTime:received,timestamp:responseAt},
      {...end,...ids,wallTime:failed,timestamp:endAt,canceled:true,errorCode:'ERR_ABORTED'});
    bindings.push({workspaceId,socket:connectionId,bound:boundAt,release});
    receipts.push({id:workspaceId,status:'removed',deleteStartedAt:del});
  }
  const entry={receipts,verifiedAt:1797583673649};
  const meta={status:'complete',start:1797583611888,end:1797583767436};
  auditCleanupStreams([entry],rows,{meta,bindings},meta.end);
  assert.deepEqual(entry.sse.map(s=>[s.state,s.before,s.after,s.atStop,s.reopened,s.observedMs,s.streams[0].releaseFromDeleteMs]),
    [['released',1,0,0,0,93787,9],['released',1,0,0,0,93787,65]]);
  // Replay the very same cancellations with the binding evidence missing.
  auditCleanupStreams([entry],rows,{meta,bindings:[]},meta.end);
  assert.ok(entry.sse.every(s=>s.state==='unknown'));
});
