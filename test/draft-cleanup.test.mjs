import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {clearFailedDraft,draftAttachments} from '../src/dev-turn.mjs';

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
  const workspaceId='ws_fixture',route='#/workspace/ws_fixture/session',actions=[];
  const row={workspaceId};
  const turn={prompt:'original draft',submitted_at:101,desktop_submit_state:'not-submitted',
    desktop_rejection:{stage:'before-session-create',reason:'model-runtime-stalled'},
    draft_input:{route,started_empty:true,input_completed_at:100}};
  let overlayOpen=true,editorText=turn.prompt;
  const visible={getClientRects:()=>[{}],closest:()=>null};
  const controls=['retry','back-to-edit','issue-report'].map(action=>({...visible,
    getAttribute:()=>action,
    click(){actions.push(action);overlayOpen=false;},
  }));
  const overlay={...visible,
    getAttribute:name=>name==='data-mw-first-send-terminal'?'before-create':'model-runtime-stalled',
    querySelectorAll:()=>controls};
  const editor={get innerText(){return editorText;},get textContent(){return editorText;}};
  const dom={location:{hash:route},localStorage:{getItem:()=>workspaceId},
    document:{activeElement:editor,querySelector:()=>editor,querySelectorAll:()=>overlayOpen?[overlay]:[]}};
  const client={async send(method,{expression}){
    assert.equal(method,'Runtime.evaluate');
    let value;
    if(expression.includes('function draftTextOrSubmit')){
      const deleting=expression.endsWith(',"delete")');
      if(deleting)editorText='';
      value={status:deleting?'attempted':'selected'};
    }else value=runInNewContext(expression,dom);
    return {result:{value}};
  }};
  assert.equal((await clearFailedDraft(client,row,turn,new Set([workspaceId]))).status,'cleared');
  assert.deepEqual(actions,['back-to-edit']);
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
