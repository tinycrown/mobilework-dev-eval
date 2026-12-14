import test from 'node:test';
import assert from 'node:assert/strict';
import { syntheticGuardEvidence } from '../src/dev-turn.mjs';
import { summarizeFirstSend } from '../src/first-send-metrics.mjs';

test('measures only the first observed overlay and does not invent unpainted stages',()=>{
  const events=[{kind:'click',at:100,visible:true},{kind:'step',label:'准备工作区',at:105},
    {kind:'step',label:'正在发送',at:130},{kind:'dismiss',at:176},{kind:'click',at:210,visible:true},
    {kind:'step',label:'其他',at:213},{kind:'dismiss',at:250}];
  const record={submitted_at:90,desktop_submit_action_returned_at:105,
    submission_http_status:204,submission_http_response_at:150,operationId:'op',status:'timeout'};
  const result=summarizeFirstSend(events,record);
  assert.equal(result.status,'observed');
  assert.equal(result.firstTurnStatus,'timeout');
  assert.equal(result.clickTo204Ms,50);
  assert.equal(result.acceptedToDismissMs,26);
  assert.deepEqual(result.steps.map(s=>s.durationMs),[25,46]);
  assert.equal(summarizeFirstSend(events.slice(0,3),record).steps[1].durationMs,null);
  assert.equal(summarizeFirstSend(events,{...record,submitted_at:200}).status,'unmatched-click');
  assert.equal(summarizeFirstSend(events,{...record,submission_http_status:500}).clickTo204Ms,null);
});

const turn={sessionId:'s',messageID:'m1'};
const guard='【MobileWorkGuard 安全拦截】 大模型使用管控 (MB01)';
const sample=()=>[
  {info:{role:'user',id:'m1',sessionID:'s'}},
  {info:{role:'assistant',id:'a1',sessionID:'s',parentID:'m1',finish:'stop',time:{completed:11}},parts:[{type:'reasoning'}]},
  {info:{role:'user',id:'m2',sessionID:'s',time:{created:12}},parts:[{type:'text',synthetic:true,text:'Your previous response ended without an answer. Give a substantive final answer now.'}]},
  {info:{role:'assistant',id:'a2',sessionID:'s',parentID:'m2',finish:'stop',time:{completed:15}},parts:[{type:'text',text:guard}]}
];
test('empty terminal with synthetic policy reply preserves both message pairs',()=>{
  assert.deepEqual(syntheticGuardEvidence(sample(),turn),{rule:'MB01',originalUser:'m1',originalAssistant:'a1',syntheticUser:'m2',syntheticAssistant:'a2'});
});
test('unrelated or incomplete turns cannot trigger synthetic policy diagnosis',()=>{
  for(const change of [
    m=>m[1].parts.push({type:'text',text:'收到'}),
    m=>m[2].parts[0].synthetic=false,m=>m[2].parts[0].text='另一条提问',
    m=>m[2].info.time.created=10,m=>m[3].info.sessionID='s2',
    m=>m[3].info.parentID='m3',m=>m[3].info.finish='tool-calls',
    m=>m[3].info.time={},m=>m[3].parts[0].text='答案',
    m=>m.push(m[2]),m=>m.pop()
  ]){
    const messages=sample();change(messages);
    assert.equal(syntheticGuardEvidence(messages,turn),null);
  }
});
