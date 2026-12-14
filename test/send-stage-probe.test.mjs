import test from 'node:test';
import assert from 'node:assert/strict';
import {stagePositions,intervals,calibratedPhases} from '../src/send-stage-probe.mjs';
import {matchSocket} from '../src/send-network-evidence.mjs';
import {summarizeFirstSend} from '../src/first-send-metrics.mjs';

const bundle = ['preparing-workspace','creating-session','initializing-session','sending-message']
  .map(n=>'c.onPhase("'+n+'")').join('\r\n')+
  '\u2028f({firstSend:!0,a:1})}finally{await s(x),b()}\nj(p=>p&&{...p,phase:"finalizing-session"}),z(null),f()';

test('bind only unique call sites and account for ECMAScript line separators',()=>{
  const p=stagePositions(bundle);
  assert.deepEqual(p.map(i=>i.lineNumber),[0,1,2,3,4,4,5,5]);
  const lines=bundle.split(/\r\n|[\u2028\n]/);
  assert.deepEqual(p.slice(4).map(i=>lines[i.lineNumber].slice(i.columnNumber,i.columnNumber+2)),['s(','b(','j(','z(']);
  assert.throws(()=>stagePositions(bundle+bundle),/Ambiguous/);
  assert.throws(()=>stagePositions(bundle.replace('sending-message','unsupported')),/Ambiguous/);
});
test('snapshot is nested in step 4 and the synchronous step 5 has its own boundary',()=>{
  const event=(phase,at)=>({phase,at,kind:'phase'});
  const events=['step1','step2','step3','step4','snapshotBegin','snapshotEnd','step5','clear'].map((p,i)=>event(p,i*4));
  const obs=intervals([...events,{kind:'step',at:12}]);
  assert.equal(obs.step4.ms,12);
  assert.equal(obs.step5.ms,4);
  assert.equal(obs.snapshotBegin.ms,4);
  assert.equal(intervals([...events,event('step3',11)]).step2,null);
  assert.equal(intervals(events.slice(1)).step1,null);
  assert.equal(intervals([event('step4',100),event('step5',10)]).step4,null);
});
test('a 152 ms wall clock step changes the cross-clock offset but not phase duration',()=>{
  const events=[{kind:'click',visible:true,at:30000},{kind:'phase',phase:'step1',at:30020},
    {kind:'step',label:'1',at:30030},{kind:'phase',phase:'step2',at:30100},{kind:'dismiss',at:30170}];
  const turn={submitted_at:29845,desktop_submit_action_returned_at:29850,submission_http_status:204,
    submission_http_response_at:30000,operationId:'a'};
  const a=calibratedPhases({events},{wallTime:29.948,timestamp:12.1},{timeOrigin:20000,navigationStart:2});
  assert.equal(a.correctionMs,-152);
  assert.equal(a.intervals.step1.ms,80);
  assert.equal(summarizeFirstSend(events,turn).status,'unmatched-click');
  assert.equal(summarizeFirstSend(a.events,turn).clickTo204Ms,152);
  assert.throws(()=>calibratedPhases({events},{},{}),/anchor/);
});
test('socket must agree on method, workspace, route, CDP connection and monotonic start',()=>{
  const req={method:'GET',route:'/workspace/:id/config',workspaceId:'ws-a'};
  const res={connectionId:42,timing:{requestTime:100}};
  const candidate={...req,kind:'request',source:1,start:100.0003,segments:[{socket:42}]};
  for(const change of [{method:'OPTIONS'},{workspaceId:'ws-b'},{start:100.006},{segments:[{socket:41}]},{route:'/other'}]){
    const other={...candidate,...change};
    assert.equal(matchSocket(req,res,[other]),null);
    assert.equal(matchSocket(req,res,[other,candidate]),candidate);
  }
  assert.equal(matchSocket(req,res,[candidate,{...candidate,source:2}]),null);
});
