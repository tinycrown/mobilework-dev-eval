import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {clearFailedDraft,draftAttachments,recoverStalledWorkspace} from '../src/dev-turn.mjs';
import {rejectedDraft} from './fixture-rejected-draft.mjs';

test('cleanup leaves preexisting text, unknown workspaces, session turns and uncertain sends untouched',async()=>{
  const row={workspaceId:'ws_fixture'};
  const owned=new Set([row.workspaceId]);
  const input={route:'#/workspace/ws_fixture/session',started_empty:true,input_completed_at:100};
  const turn={prompt:'line one\nline two\n',draft_input:input};
  const noTouch={send(){throw Error('The window must not be touched');}};
  for(const [candidate,scope] of [
    [{prompt:turn.prompt},owned],
    [{...turn,draft_input:{...input,started_empty:false}},owned],
    [turn,new Set()],
    [{...turn,submitted_at:101},owned],
    [{...turn,submitted_at:101,desktop_submit_state:'not-submitted',desktop_rejection:{
      stage:'before-session-create',reason:'model-runtime-stalled',contradictory_http_observed_at:102}},owned],
    [{...turn,messageID:'msg_accepted'},owned],
    [{...turn,sessionId:'ses_real'},owned],
    [{...turn,draft_input:{...input,route:input.route+'/ses_other'}},owned],
  ])assert.equal((await clearFailedDraft(noTouch,row,candidate,scope)).status,'preserved');
});

test('cleanup returns from the proven terminal overlay without retrying submission',async()=>{
  for(const options of [{},{prompt:'加载 qa-receipt 技能\n读取工单\n\n保留空行\n',delay:true}]){
    const f=rejectedDraft(options);
    assert.equal((await f.clear()).status,'cleared');
    assert.deepEqual(f.actions,['back-to-edit','a','Delete']);
    assert.equal(f.editor.textContent,'');
  }
});

test('a real edit or changed line count must not match even when innerText equals the expected string',async()=>{
  await Promise.all(['a\nb','a\n\nb '].map(async restored=>{
    const f=rejectedDraft({prompt:'a\n\nb',restored});
    assert.equal((await f.clear()).reason,'text-changed');
    assert.deepEqual(f.actions,['back-to-edit']);
  }));
});

test('late HTTP while selecting prevents deletion and a reappearing draft is not reported clean',async()=>{
  const late=rejectedDraft({afterSelect:turn=>{turn.desktop_rejection.contradictory_http_observed_at=102;}});
  assert.equal((await late.clear()).reason,'send-attempted-or-session');
  assert.deepEqual(late.actions,['back-to-edit','a']);
  const changed=rejectedDraft({afterDelete:set=>setTimeout(()=>set('个人草稿'),40)});
  assert.equal((await changed.clear()).status,'unverified');
  assert.equal(changed.editor.textContent,'个人草稿');
  assert.deepEqual(changed.actions,['back-to-edit','a','Delete']);
});

function stalledPage(){
  const f=rejectedDraft({restored:''});
  const {dom,row,client,actions}=f;
  const ws={id:row.workspaceId,path:'/qa/fixture'},origin='http://127.0.0.1:9000';
  const state={selectedWorkspaceId:ws.id,workspaces:[ws],baseUrl:origin,tokenPresent:true,connected:true,loading:true};
  row.turns=[];
  dom.document.readyState='complete';
  dom.location.reload=()=>actions.push('reload');
  Object.assign(dom,{window:{__openwork:{slice:()=>state},stop:()=>actions.push('stop-loads')},URL,performance:{timeOrigin:1}});
  const args={row,ws,origin,client,signal:AbortSignal.timeout(1500),verifyBinding:async()=>{}};
  return {...f,state,args,run:()=>recoverStalledWorkspace(args)};
}

test('a stalled page cannot be reloaded over a different route, changed text, active task or uncertain submission',async()=>{
  for(const alter of [
    f=>{f.dom.location.hash='#/workspace/other/session';},
    f=>{f.state.selectedWorkspaceId='ws_other';},
    f=>{f.state.tokenPresent=false;},
    f=>{f.dom.localStorage.getItem=()=>'ws_other';},
    f=>{f.dom.document.querySelector=s=>s.includes('停止')?{}:null;},
    f=>{Object.defineProperty(f.editor,'textContent',{value:'个人输入'});},
    f=>{f.row.turns=[f.turn];f.row.draft_cleanup={status:'preserved'};},
    f=>{f.row.turns=[f.turn];f.row.draft_cleanup={status:'cleared'};
      f.args.verifyBinding=async()=>{f.turn.desktop_submit_state='attempted';};},
  ]){
    const f=stalledPage();
    alter(f);
    await f.run();
    assert.equal(f.row.workspace_recovery.status,'skipped');
    assert.deepEqual(f.actions,[]);
  }
});

test('a renderer timeout before input can reload once but a stale document cannot prove recovery',async()=>{
  const f=stalledPage();
  f.args.signal=AbortSignal.timeout(480);
  await assert.rejects(f.run(),{name:'AbortError'});
  assert.deepEqual(f.actions,['stop-loads','reload']);
  assert.equal(f.row.workspace_recovery.status,'unverified');
  assert.equal(f.row.workspace_recovery.reason,'document');
});

test('attachment observation accepts the current hover-only controls and the legacy chip',()=>{
  const visible={getClientRects:()=>[{}],closest:()=>null};
  const currentRemove={matches:selector=>selector==='button[type="button"]',
    getAttribute:name=>name==='aria-label'?'Remove':null,getClientRects:()=>[]};
  const unrelated={...visible,tagName:'SPAN',textContent:'mention',
    nextElementSibling:{...currentRemove,getAttribute:()=>null}};
  const current={...visible,tagName:'SPAN',textContent:'delivery.docx',nextElementSibling:currentRemove};
  const old={...visible,tagName:'DIV',textContent:'orders.csv',
    parentElement:{parentElement:{querySelector:()=>visible}}};
  const hidden={...current,textContent:'foreign.txt',getClientRects:()=>[]};
  const root={querySelectorAll:()=>[unrelated,current,old,hidden]};
  const document={querySelector:()=>({closest:()=>root})};
  const names=runInNewContext('('+draftAttachments.toString()+')("fixture")',{document});
  assert.deepEqual([...names],['delivery.docx','orders.csv']);
});

test('a remounted attachment requires the original File, even if the filename is unchanged',()=>{
  const record={names:['notes.md'],token:'qa',route:'#/workspace/ws_fixture/session',workspaceId:'ws_fixture'};
  const original=new File(['test'],'notes.md');
  const visible={getClientRects:()=>[{}],closest:()=>null};
  let clicks=0;
  const button=file=>({isConnected:true,matches:()=>true,getAttribute:()=>'Remove',click:()=>clicks++,
    __reactFiber$qa:{return:{key:'key1',return:{memoizedProps:{attachments:[{id:'key1',name:'notes.md',file}]}}}}});
  const chip={...visible,tagName:'SPAN',textContent:'notes.md',nextElementSibling:button(original)};
  const root={matches:()=>true,querySelectorAll:()=>[chip],querySelector:()=>({...visible,innerText:'',querySelector:()=>null})};
  const picker={closest:()=>root};
  const document={querySelector:()=>picker,querySelectorAll:sel=>sel==='input'?[picker]:[]};
  const ctx={document,File,record,window:{},location:{hash:record.route},localStorage:{getItem:()=>record.workspaceId}};
  const step=op=>runInNewContext('('+draftAttachments.toString()+')("input",record,op)',{...ctx,op});
  assert.equal(step('claim').status,'claimed');
  chip.nextElementSibling=button(new File(['test'],'notes.md'));
  assert.equal(step('remove').status,'preserved');
  chip.nextElementSibling=button(null);
  assert.equal(step('remove').status,'preserved');
  assert.equal(clicks,0);
  chip.nextElementSibling=button(original);
  assert.equal(step('remove').status,'attempted');
  assert.equal(clicks,1);
});
