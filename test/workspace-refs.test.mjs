import test from 'node:test';
import assert from 'node:assert/strict';
import { attachReferenceProbes, describeRefs, joinSocketRefs, parseReferenceEvent, registryPath, retentionPath } from '../src/workspace-refs.mjs';

const id = 'ws_a', sid = 'ses_one';
const track = (kind, ms, value, owner=true) => ({kind,ms,value,workspaceId:id,sessionId:sid,
  callers:owner?['sync-registry.ts:198','system-notification-session-retention.ts:49']:['runtime-sync.tsx:25']});
const snapshot = (overrides={},ms=11000) => ({ms,cap:3,selected:'ws_b',entries:[
  {workspaceId:id,current:true,refs:0,hitl:[],pending:[],tracked:[[sid,1]],retained:[],idleCandidate:false,...overrides}
]});
const events = [
  track('track+',1000,0,false),track('track+',2000,1),track('track-',3000,2,false),
  track('notification-delay',4000,60000),track('notification-release',64000,null),track('track-',64001,1),
  track('retain',64001,600000)
];

test('MW-12 attributes the last reference after the UI releases its own',()=>{
  const [entry]=describeRefs(snapshot(),events);
  assert.equal(entry.reason,'system-notification');
  assert.equal(entry.sessions[0].delayAt,4000);
  const [idle]=describeRefs(snapshot({tracked:[],retained:[sid],idleCandidate:true},64500),events);
  assert.equal(idle.reason,'idle-retained');
  assert.equal(describeRefs(snapshot({},64500),events)[0].reason,'other-or-unknown-track');
});

test('MW-12 never attributes a timer alone, an ambiguous balance, another session or a disposed generation',()=>{
  for(const e of [
    events.filter(x=>x.kind==='notification-delay'),
    events.filter(x=>x.ms!==3000),
    events.map(x=>({...x,sessionId:'ses_wrong'})),
    events.map(x=>({...x,workspaceId:'ws_wrong'})),
    [...events,track('dispose',6000),track('track+',7000,0,false)],
    [...events,track('clear',6100),track('track+',6200,0,false)],
  ]) assert.equal(describeRefs(snapshot(),e)[0].reason,'other-or-unknown-track');
  assert.equal(describeRefs(snapshot({pending:[sid]}),events)[0].reason,'hitl-present');
  assert.equal(describeRefs(snapshot({refs:1}),events)[0].reason,'workspace-reference');
});

test('MW-12 socket binding crosses UI release but unobserved release stays unknown',()=>{
  const records = [1,2].map(socket=>({kind:'socket-lifecycle',socket,bindings:[
    {boundAt:6,source:50+socket,workspaceId:socket===1?id:null,method:'GET',isSse:true,
      inUseEndAt:socket===1?80:null}]}));
  const before = joinSocketRefs(snapshot(),events,records,{wallTime:100,timestamp:100});
  assert.equal(before.confirmed,1);
  assert.equal(before.sockets[0].registry.reason,'system-notification');
  assert.equal(before.sockets[1].status,'unknown-release');
  assert.equal(before.sockets[1].registry,null);
  const after = joinSocketRefs(snapshot({tracked:[],retained:[sid],idleCandidate:true},65000),events,records,{wallTime:100,timestamp:100});
  assert.equal(after.sockets[0].registry.reason,'idle-retained');
  assert.equal(joinSocketRefs(snapshot({},83000),events,records,{wallTime:100,timestamp:100}).confirmed,0);
});

test('MW-12 stack sanitization drops paths, query strings, unrelated console data and malformed IDs',()=>{
  const p={type:'debug',args:['key','track+',1000,id,sid,0].map(value=>({value})),
    stackTrace:{callFrames:[{url:'http://localhost:5173/private/path/runtime-sync.tsx?t=secret',lineNumber:4}]}};
  assert.equal(parseReferenceEvent(p,'another'),undefined);
  assert.deepEqual(parseReferenceEvent(p,'key').callers,['runtime-sync.tsx:5']);
  p.args[3].value='ws_a?token=secret';
  assert.equal(parseReferenceEvent(p,'key'),undefined);
});

test('MW-12 refuses an ambiguous module or a shifted Vite line',async()=>{
  const scripts=[registryPath,retentionPath].map((file,i)=>({url:'http://localhost:5173'+file,scriptId:String(i)}));
  await assert.rejects(attachReferenceProbes({},scripts.concat(scripts),'t'),/Expected one/);
  const page={send:async method=>method==='Debugger.getScriptSource'?{scriptSource:'business.refs++;'}:
    method==='Debugger.getPossibleBreakpoints'?{locations:[{lineNumber:0}]}:{actualLocation:{lineNumber:1}}};
  await assert.rejects(attachReferenceProbes(page,scripts,'t'),/Moved logpoint/);
});
