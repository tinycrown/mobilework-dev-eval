import test from 'node:test';
import assert from 'node:assert/strict';
import {clearFailedDraft} from '../src/dev-turn.mjs';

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
    [{...turn,messageID:'msg_accepted'},owned],
    [{...turn,sessionId:'ses_real'},owned],
    [{...turn,draft_input:{...input,route:input.route+'/ses_other'}},owned],
  ])assert.equal((await clearFailedDraft(noTouch,row,candidate,scope)).status,'preserved');
});
