import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import { attachReferenceProbes, describeRefs, joinSocketRefs, parseReferenceEvent, readRegistry, registryPath, retentionPath } from '../src/workspace-refs.mjs';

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

const observed = 'http://127.0.0.1:8123';
function registrySnapshot(entries, caps={maxUnselectedWorkspaceSyncs:1}) {
  const syncs = new Map();
  for (const [i, {name,remote,tracked=[],retained=[],refs=0,recovering=[],suspended=false,offline=false}] of entries.entries()) {
    const input = {workspaceId:name,baseUrl:(remote?'https://private.example':observed)+'/workspaces/'+name+'?token=secret'};
    const entry = {input,refs,business:{disposed:false,recovery:{recovering:new Map(recovering.map(s=>[s,'secret']))}},
      disposed:suspended||offline,transportSuspendedForBudget:suspended,
      trackedSessionRefs:new Map(tracked.map(s=>[s,1])),retainedSessionTimers:new Map(retained.map(s=>[s,3])),
      hitlSessionReleases:new Map(tracked.filter(s=>s==='ses_wait').map(s=>[s,()=>{}]))};
    entry.business.current = entry;
    syncs.set(i,entry);
  }
  // Mirrors Runtime.callFunctionOn: the function does not close over Node globals.
  const sample = runInNewContext('('+readRegistry.toString()+')',{window:{},performance,URL})
    .call({...caps,syncs,hasUnansweredHitl:(_,s)=>s==='ses_wait'},observed);
  return JSON.parse(JSON.stringify(sample));
}

test('MW-12 groups soft caps by server, protects active/recovering sessions and keeps URLs out of snapshots',()=>{
  const s=registrySnapshot([
    {name:'ws_idle',retained:[sid]}, {name:'ws_wait',tracked:['ses_wait']},
    {name:'ws_mixed',tracked:['ses_wait',sid]}, {name:'ws_recovery',recovering:[sid],retained:[sid]},
    {name:'ws_selected',refs:1}, {name:'ws_suspended',suspended:true,tracked:['ses_wait']},
    {name:'ws_inactive',offline:true,retained:[sid]}, {name:'ws_remote',remote:true,retained:[sid]},
  ]);
  assert.equal(s.cap,1);
  assert.equal(s.budget.policy,'per-origin-soft');
  assert.deepEqual(s.budget.groups,[
    {origin:'observed',candidates:4,protected:2,excess:3,protectedOverage:1,suspended:['ws_suspended']},
    {origin:'origin-1',candidates:1,protected:0,excess:0,protectedOverage:0,suspended:[]},
  ]);
  assert.deepEqual(s.entries.map(e=>e.priority),[0,1,2,2,null,null,null,0]);
  assert.deepEqual(s.entries.filter(e=>e.idleCandidate).map(e=>e.workspaceId),['ws_idle','ws_remote']);
  const descriptions = describeRefs(s,[]);
  assert.deepEqual(descriptions.map(e=>e.reason),['idle-retained','hitl-present','other-or-unknown-track',
    'recovering','workspace-reference','budget-suspended','transport-inactive','idle-retained']);
  assert.equal(descriptions[5].businessReason,'hitl-present');
  assert.equal(descriptions[5].disposed,false);
  assert.equal(descriptions[5].transportDisposed,true);
  assert.equal(joinSocketRefs(s,[],[],null,4).idleCandidates,1);
  s.entries[5].pending=[];
  assert.equal(describeRefs(s,[])[5].businessReason,'other-or-unknown-track');
  assert.doesNotMatch(JSON.stringify(s),/private\.example|127\.0\.0\.1|secret/);
});

test('MW-12 budget suspension alone never confirms a socket release, or matches a different origin',()=>{
  const s=registrySnapshot([{name:id,remote:true,refs:1},{name:id,suspended:true,tracked:['ses_wait']}]);
  const records=[{kind:'socket-lifecycle',socket:22,bindings:[
    {boundAt:3,source:19,workspaceId:id,method:'GET',isSse:true,inUseEndAt:9}]}];
  const before=joinSocketRefs(s,[],records,null,5);
  assert.equal(before.confirmed,1);
  assert.equal(before.sockets[0].registry.reason,'budget-suspended');
  assert.deepEqual(before.budget.groups.find(g=>g.origin==='observed').suspended,[id]);
  assert.equal(joinSocketRefs(s,[],records,null,10).confirmed,0);
  s.entries.pop();
  assert.equal(joinSocketRefs(s,[],records,null,5).sockets[0].registry,null);
});

test('MW-12 recognizes the previous global idle-only cap; unknown policies are rejected',()=>{
  const entries=[{name:id,retained:[sid]},{name:'ws_b',tracked:['ses_wait']},{name:'ws_c',remote:true,retained:[sid]}];
  const s=registrySnapshot(entries,{maxIdleRetainedWorkspaceSyncs:3});
  assert.equal(s.cap,3);
  assert.equal(s.budget.policy,'idle-retained');
  assert.equal(s.budget.groups.length,1);
  assert.equal(s.budget.groups[0].candidates,2);
  assert.throws(()=>registrySnapshot(entries,{}),/Unknown or ambiguous/);
  assert.throws(()=>registrySnapshot(entries,{maxIdleRetainedWorkspaceSyncs:3,maxUnselectedWorkspaceSyncs:1}),/ambiguous/);
});

test('MW-12 Vite logpoints use the correct locals for both eviction algorithms',async()=>{
  const scripts=[registryPath,retentionPath].map((path,i)=>({url:'http://localhost:5173'+path,scriptId:String(i)}));
  const refLines=['business.refs++;','business.refs--;','entry.trackedSessionRefs.set(normalized,',
    'const current = entry2.trackedSessionRefs.get(normalized)','business.retainedSessionTimers.set(sessionId,',
    'entry.trackedSessionRefs.delete(sessionId)','entry.business.disposed = true'];
  const legacy=['const excess = idleRetained.length - maxIdleRetainedWorkspaceSyncs;'];
  const modern=['const excess = candidates.length - maxUnselectedWorkspaceSyncs;',
    'entry.transportSuspendedForBudget = true;','entry.dispose = start(entry);'];
  const notifications=['held.set(key,','entry.releaseTimer = schedule(','cancel(existing.releaseTimer)','entry.release();'];
  async function attach(budget) {
    const lines=[[...refLines,...budget],notifications];
    const entry={input:{workspaceId:id},refs:0,needsReconnectReconcile:true};
    const logged=[];
    const page={send:async(method,p)=>{
      if(method==='Debugger.getScriptSource')return {scriptSource:lines[p.scriptId].join('\n')};
      if(method==='Debugger.getPossibleBreakpoints')return {locations:lines[p.start.scriptId].map((_,lineNumber)=>({lineNumber}))};
      if(p.condition.includes('"evict-check"')||p.condition.includes('"budget-suspend"')||p.condition.includes('"transport-start"')){
        const scope=budget===legacy?{idleRetained:[1,2,3]}:{entry,candidates:[{entry},{entry}]};
        const console={debug:(...args)=>logged.push(parseReferenceEvent({type:'debug',args:args.map(value=>({value}))},'key'))};
        assert.equal(runInNewContext(p.condition,{...scope,console}),false);
      }
      return {actualLocation:p.location};
    }};
    const installed=await attachReferenceProbes(page,scripts,'key');
    return [installed.length,logged.map(e=>[e.kind,e.workspaceId,e.value])];
  }
  assert.deepEqual(await attach(legacy),[12,[['evict-check',null,3]]]);
  assert.deepEqual(await attach(modern),[14,[['evict-check',id,2],['budget-suspend',id,0],['transport-start',id,1]]]);
  await assert.rejects(attach([...legacy,...modern]),/Ambiguous registry budget/);
});
