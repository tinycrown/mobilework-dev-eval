import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { observeQuestions, readBackQuestions, reconcileQuestionReplies } from '../src/question-assist.mjs';
import { createNetworkObserver } from '../src/dev-observation.mjs';
import { present } from '../src/report.mjs';
import { questionDeadline, cleanupQuestion, observeLateQuestions } from '../src/question-timeout.mjs';
import { questionGrace } from '../src/campaign.mjs';
import { isLegacyWrite02, needsProtocolRoot, write02Prompt } from '../src/protocol-prompts.mjs';
import { desktopTransitionGuard, pendingAcceptedDesktopSettlement, pendingDesktopReplyRecovery } from '../src/dev-observation.mjs';

function fixture() {
  const sessionID='ses_demo';
  const tool={messageID:'msg_step',callID:'call_qa'};
  const turn={index:1,sessionId:sessionID,messageID:'msg_user',status:'running'};
  const questions=[{question:'选哪种格式？',options:[{label:'表格'},{label:'图片'}]}];
  const request={id:'que_demo',tool:{...tool},sessionID,questions:structuredClone(questions)};
  const state={status:'running',input:{questions}};
  const messages=[
    {info:{id:turn.messageID,role:'user',sessionID}},
    {info:{id:tool.messageID,role:'assistant',parentID:turn.messageID,sessionID},
      parts:[{type:'tool',tool:'question',callID:tool.callID,state}]}
  ];
  const actions=[], reads=[], pending=[request], network=[];
  const ws={id:'ws_demo',path:process.cwd()};
  const session={id:sessionID,directory:ws.path};
  const context={ws,row:{workspaceId:ws.id,turns:[turn]},questionMode:'first',network,save:async()=>{},
    async readEngine(route){
      reads.push(route);
      if(route==='/session/'+sessionID)return session;
      if(route==='/question?'+new URLSearchParams({directory:session.directory}))return pending;
      throw Error('Unexpected lookup');
    },
    client:{async send(method,{expression}){
      assert.equal(method,'Runtime.evaluate');
      actions.push(JSON.parse(expression.slice(expression.lastIndexOf(')(')+2,-1)));
      return {result:{value:{status:'clicked',clicked_at:Date.now()}}};
    }}};
  const step=()=>observeQuestions(context,turn,messages,new AbortController().signal);
  const event=()=>turn.question_events[0];
  return {context,turn,session,questions,request,state,messages,actions,reads,pending,network,step,event};
}

test('cancel fixture never chooses the first answer and only rejects one verified pending request',async()=>{
  for(const option of ['eligible','manual','changed','failed','unbound']){
    const f=fixture();
    const id='WB-QUESTION-02';
    f.context.row.case_id=id;
    f.context.job={case_id:id,generic_driver:'protocol',expected:{calls:[{tool:'question',status:'error'}]}};
    if(option==='manual')f.context.questionMode='manual';
    if(option==='unbound')f.request.tool.callID='different';
    f.context.client.send=async(method,{expression})=>{
      assert.match(expression,/"action":"verify-reject"/);
      if(option==='changed')f.request.id='que_other';
      return {result:{value:{status:'verified'}}};
    };
    let count=0;
    f.context.rejectProtocolQuestion=async key=>{
      count++;
      assert.equal(key,'que_demo');
      if(option==='failed')throw Error('timeout');
      return {status:200};
    };
    await f.step();await f.step();
    assert.equal(count,['eligible','failed'].includes(option)?1:0);
    assert.equal(f.event().first_option,undefined);
    f.state.status='error';
    await f.step();
    if(option==='eligible')assert.equal(f.event().protocol_reject.status,'confirmed');
    if(option==='failed')assert.equal(f.event().protocol_reject.status,'unconfirmed');
  }
});

function lateFixture() {
  const f=fixture();
  f.context.job={prompts:['test']};
  Object.assign(f.turn,{status:'timeout',submitted_at:1,ended_at:100,submission_http_status:204,submit_request_id:'r',
    desktop_user_message_observed_at:3,engine_user_message_observed_at:4});
  f.network.push({workspaceId:'ws_demo',sessionId:'ses_demo',messageID:'msg_user',started_at:1,response_at:2,
    request_id:'r',method:'POST',path:'/workspace/ws_demo/mobilecoder/session/ses_demo/prompt_async',http_status:204});
  Object.assign(f.context.row,{status:'timeout',workspace_network:structuredClone(f.network)});
  f.poll=()=>observeLateQuestions(f.context,f.turn,f.messages,new AbortController().signal);
  return f;
}

test('a question first seen during recovery is answered once and requires both the original tool and HTTP confirmation',async()=>{
  const f=lateFixture();
  await f.poll();
  await f.poll();
  const ev=f.event(), answer=ev.first_option;
  assert.equal(ev.observed_in_settlement,true);
  assert.equal(answer.status,'submitted');
  assert.equal(f.actions.length,1);
  assert.deepEqual(f.actions[0].owner,{workspaceId:'ws_demo',userId:'msg_user'});
  assert.equal(f.turn.status,'timeout');
  f.state.status='completed';
  await f.poll();
  assert.equal(f.turn.pending_question,undefined);
  assert.equal(answer.status,'unconfirmed');
  f.network.push({method:'POST',workspaceId:'ws_demo',path:'/workspace/ws_demo/mobilecoder/question/que_demo/reply',
    started_at:answer.submitted_at+1,http_status:200,question_answers_sha256:answer.expected_sha256});
  await f.poll();
  assert.equal(f.actions.length,1);
  assert.equal(answer.status,'confirmed');
});

test('CDP replacement reads the finished tool without replaying or guessing a missing POST response',async()=>{
  const f=lateFixture();
  await f.poll();
  const answer=f.event().first_option;
  f.context.row.workspace_network.push({method:'POST',workspaceId:'ws_demo',path:'/workspace/ws_demo/mobilecoder/question/que_demo/reply',
    started_at:answer.submitted_at+1,question_answers_sha256:answer.expected_sha256});
  const refresh=()=>readBackQuestions(f.context.row,f.turn,f.messages,new AbortController().signal,async()=>{});
  await refresh();
  assert.equal(answer.status,'submitted');
  f.state.status='completed';
  await refresh();
  assert.equal(f.event().status,'completed');
  assert.equal(f.turn.pending_question,undefined);
  assert.equal(answer.status,'unconfirmed');
  assert.equal(answer.http_status,null);
  assert.equal(f.actions.length,1);
});

test('a late poll cannot answer a different turn, an unbound request or a previously sent question',async()=>{
  for (const change of [
    f=>f.turn.submit_request_id='different', f=>f.turn.stop_requested=true,
    f=>f.turn.submission_correlation='ambiguous-http', f=>f.network[0].http_status=0,
    f=>f.context.questionMode='manual', f=>f.request.tool.callID='another',
    f=>f.network.push({...f.network[0],request_id:'other'}),
    f=>f.messages.push({info:{role:'user',id:'msg_later',sessionID:'ses_demo'}}),
    f=>f.network.push({method:'POST',workspaceId:'ws_demo',path:'/workspace/ws_demo/mobilecoder/question/que_demo/reply'})
  ]) {
    const f=lateFixture();
    change(f);
    await f.poll();
    assert.equal(f.actions.length,0,String(change));
  }
});

test('late polls keep one deadline and do not click after its expiry',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const f=lateFixture();
  f.context.questionTimeoutSeconds=5;
  f.pending.length=0;
  await f.poll();
  t.mock.timers.tick(4900);
  await f.poll();
  t.mock.timers.tick(1500);
  f.pending.push(f.request);
  await f.poll();
  assert.equal(f.turn.question_timeout.detected_at,1000);
  assert.equal(f.turn.question_timeout.source,'question');
  assert.equal(f.actions.length,0);
  assert.equal(desktopTransitionGuard([f.turn],f.context.row).reason,'QUESTION_SETTLEMENT_UNCONFIRMED');
});

test('case grace is limited to the remaining time of the current bound question',async()=>{
  const f=lateFixture();
  f.turn.status='running';
  f.context.questionMode='manual';
  await f.step();
  const row=f.context.row, at=f.event().detected_at;
  const grace=questionGrace(row,60,at+2400);
  assert.equal(grace.seconds,57.6);
  assert.equal(questionGrace(row,60,at+60000),null);
  row.question_grace=grace;
  assert.equal(questionGrace(row,60,at+3000),null);
  delete row.question_grace;
  f.turn.pending_question.callID='other';
  assert.equal(questionGrace(row,60,at+3000),null);
});

test('only the known incomplete write-02 prompt with the matching fixture is upgraded',()=>{
  const c={case_id:'WB-WRITE-02',driver:'protocol',source:'mobilework-workbuddy-derived',
    expected:{files:{'result.txt':{text:'status=approved\n'}}}};
  const old=['先核对已有交付回执，再按新内容完整替换，源文件保持原样。'];
  assert.ok(isLegacyWrite02(c,old));
  assert.match(write02Prompt,/read.*write.*status=approved.*read.*source\.txt/);
  assert.equal(isLegacyWrite02(c,['自定义题面']),false);
  assert.equal(isLegacyWrite02({...c,expected:{}},old),false);
});

test('protocol file cases get a workspace base path, without rewriting unrelated or explicit prompts',()=>{
  const c={driver:'protocol',source:'mobilework-workbuddy-derived'};
  assert.equal(needsProtocolRoot({...c,input:{files:['file.txt']}},'读取文件'),true);
  assert.equal(needsProtocolRoot({...c,expected:{files:{'confirmation.txt':{}}}},'写入回执'),true);
  assert.equal(needsProtocolRoot({...c,expected:{absent:['confirmation.txt']}},'取消'),true);
  assert.equal(needsProtocolRoot({...c,expected:{unchanged:['file']}},'读取 {{CASE}}/file'),false);
  assert.equal(needsProtocolRoot(c,'建立待办'),false);
  assert.equal(needsProtocolRoot({...c,source:'other',input:{files:['test']}},'读取文件'),false);
});

test('first is the default, with an explicit observe-only manual mode',async()=>{
  assert.equal((await loadConfig()).questionMode,'first');
  assert.equal((await loadConfig()).questionTimeoutSeconds,60);
  assert.equal((await loadConfig(undefined,{questionTimeoutSeconds:120})).questionTimeoutSeconds,120);
  for(const seconds of [0,-1,0.5,NaN,2147484])await assert.rejects(loadConfig(undefined,{questionTimeoutSeconds:seconds}),/questionTimeoutSeconds/);
  assert.equal((await loadConfig(undefined,{questionMode:'manual'})).questionMode,'manual');
  await assert.rejects(loadConfig(undefined,{questionMode:'all'}),/questionMode/);
  const f=fixture();
  f.context.questionMode='manual';
  await f.step();
  assert.equal(f.turn.pending_question.callID,'call_qa');
  assert.equal(f.reads.length,0);
  f.state.status='completed';
  await f.step();
  assert.equal(f.turn.pending_question,undefined);
  assert.equal(f.event().status,'completed');
  assert.equal(f.actions.length,0);
});

test('repeated polls and partial snapshots cannot restart the independent timer',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const f=fixture();
  f.context.questionMode='manual';
  const clock=questionDeadline(f.turn,new AbortController().signal);
  const poll=messages=>observeQuestions(f.context,f.turn,messages,clock.signal,clock);
  await poll(f.messages);
  t.mock.timers.tick(59000);
  await poll(f.messages);
  await poll([]);
  assert.equal(clock.signal.aborted,false);
  t.mock.timers.tick(1000);
  assert.equal(clock.signal.reason.code,'QUESTION_INPUT_TIMEOUT');
  assert.equal(f.event().elapsed_ms,60000);
  assert.equal(f.turn.question_timeout.callID,f.request.tool.callID);
  assert.equal(f.actions.length,0);
  clock.dispose();
});

test('finishing a question disarms its deadline and a new call gets a fresh budget',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const f=fixture();
  f.context.questionMode='manual';
  const clock=questionDeadline(f.turn,new AbortController().signal,2);
  const poll=()=>observeQuestions(f.context,f.turn,f.messages,clock.signal,clock);
  await poll();
  t.mock.timers.tick(1500);
  f.state.status='completed';
  await poll();
  t.mock.timers.tick(3000);
  f.messages[1].parts.push({type:'tool',tool:'question',callID:'next',state:{status:'running'}});
  await poll();
  t.mock.timers.tick(1999);
  assert.equal(clock.signal.aborted,false);
  t.mock.timers.tick(1);
  assert.equal(f.turn.question_timeout.callID,'next');
  assert.equal(f.event().timed_out_at,undefined);
  clock.dispose();
});

test('case expiry while waiting skips late-reply budgets but never unlocks a pending turn',async()=>{
  const f=fixture();
  const parent=new AbortController();
  const clock=questionDeadline(f.turn,parent.signal);
  f.context.questionMode='manual';
  await observeQuestions(f.context,f.turn,f.messages,clock.signal,clock);
  parent.abort(new DOMException('case expired','TimeoutError'));
  clock.dispose();
  assert.equal(f.turn.question_timeout.source,'case');
  Object.assign(f.turn,{submitted_at:1,status:'timeout',ended_at:100,submission_http_status:204,submit_request_id:'r'});
  f.network.push({workspaceId:'ws_demo',sessionId:'ses_demo',messageID:'msg_user',started_at:1,response_at:2,
    request_id:'r',method:'POST',path:'/workspace/ws_demo/mobilecoder/session/ses_demo/prompt_async',http_status:204,
    operation_id_source:'response_header',operationId:'op_'+'a'.repeat(64)});
  const row={...f.context.row,status:'timeout',workspace_network:f.network};
  const job={prompts:['test']};
  assert.equal(pendingAcceptedDesktopSettlement(row),false);
  assert.equal(pendingDesktopReplyRecovery(job,row),null);
  assert.equal(desktopTransitionGuard(row.turns,row).reason,'QUESTION_SETTLEMENT_UNCONFIRMED');
  f.request.tool.callID='another';
  await cleanupQuestion({...f.context,turn:f.turn,signal:new AbortController().signal});
  assert.equal(f.turn.question_cleanup.status,'unverified');
  assert.equal(f.actions.length,0);
  assert.equal(f.reads.length,2);
  f.turn.engine_terminal_observed_at=99;
  assert.ok(desktopTransitionGuard(row.turns,row));
  f.turn.desktop_submit_state='settled';
  assert.equal(desktopTransitionGuard(row.turns,row),null);
});

test('batch cancellation and disposed clocks cannot manufacture question timeouts',()=>{
  for(const cancelled of [true,false]){
    const parent=new AbortController(),turn={};
    const clock=questionDeadline(turn,parent.signal);
    clock.observe({status:'waiting',detected_at:Date.now()});
    if(cancelled)parent.abort(Error('user cancelled'));
    clock.dispose();
    if(!cancelled)parent.abort(new DOMException('late','TimeoutError'));
    assert.equal(turn.question_timeout,undefined);
  }
});

test('multi choice selects only the first item, sends once, joins a later 200 without recording raw answers',async()=>{
  const f=fixture();
  f.questions[0].multiple=f.request.questions[0].multiple=true;
  await f.step(); await f.step(); await f.step();
  assert.deepEqual(f.actions.map(a=>a.action),['select','send']);
  const observer=createNetworkObserver(()=>{});
  const origin='http://127.0.0.1:5511';
  const url=origin+'/workspace/ws_demo/mobilecoder/question/que_demo/reply?directory=ignored';
  observer.scope(origin,['ws_demo'],f.network);
  observer.observe('Network.requestWillBeSent',{requestId:'cdp-1',timestamp:1,wallTime:(Date.now()+2)/1000,
    request:{url,method:'POST',postData:JSON.stringify({answers:[['表格']]})}});
  f.state.status='completed';
  await f.step();
  const answer=f.event().first_option;
  assert.equal(answer.status,'unconfirmed');
  observer.observe('Network.responseReceived',{requestId:'cdp-1',timestamp:1.5,response:{url,status:200}});
  const reconcile=()=>reconcileQuestionReplies(f.turn,'ws_demo',f.network);
  reconcile();
  assert.equal(answer.status,'confirmed');
  assert.equal(answer.matched,true);
  assert.deepEqual(present(f.context.row).questions[0].selected,[1]);
  assert.doesNotMatch(JSON.stringify(f.network),/表格/);
  f.network[0].question_answers_sha256='wrong';
  reconcile();
  assert.equal(answer.status,'failed');
  f.network.push({...f.network[0],request_id:'cdp-2'});
  reconcile();
  assert.equal(answer.status,'ambiguous');
});

test('free text, mixed questionnaires and ambiguous or stale requests never trigger a click',async()=>{
  for (const change of [
    f=>f.request.tool.callID='other',
    f=>f.request.tool.messageID='older',
    f=>f.request.sessionID='ses_child',
    f=>f.request.expiresAt=Date.now()-1000,
    f=>f.request.questions[0].options.reverse(),
    f=>f.pending.push({...f.request,id:'que_other'}),
    f=>f.session.directory=process.cwd()+'/..',
    f=>f.messages.push({info:{id:'msg_later',role:'user',sessionID:f.session.id}}),
    f=>f.context.row.workspaceId='ws_other',
    f=>f.turn.submission_correlation='ambiguous-http',
    f=>f.request.questions.push({question:'请输入补充条件',options:[]}),
    f=>f.request.questions[0].options=[],
    f=>f.network.push({workspaceId:'ws_demo',method:'POST',path:'/workspace/ws_demo/mobilecoder/question/que_demo/reject'}),
  ]){
    const f=fixture();
    change(f);
    await f.step();
    assert.equal(f.actions.length,0,String(change));
  }
});

test('a CDP timeout after dispatch is never replayed and does not count as a successful answer',async()=>{
  const f=fixture();
  let clicks=0;
  f.context.client.send=async()=>{clicks++;throw Object.assign(Error('late'),{code:'CDP_TIMEOUT'});};
  await f.step();
  await f.step();
  assert.equal(clicks,1);
  assert.equal(f.event().first_option.status,'unconfirmed');
  assert.equal(f.turn.pending_question.callID,'call_qa');
});

test('back-to-back question tools close the previous event and answer the new one independently',async()=>{
  const f=fixture();
  await f.step();
  f.state.status='completed';
  f.request.id='que_second';
  f.request.tool.callID='call_next';
  f.messages[1].parts.push({type:'tool',tool:'question',callID:'call_next',
    state:{status:'running',input:{questions:f.questions}}});
  await f.step();
  assert.deepEqual(f.turn.question_events.map(e=>[e.questionId,e.status]),[['que_demo','completed'],['que_second','waiting']]);
  assert.equal(f.turn.pending_question.callID,'call_next');
  assert.equal(f.actions.length,2);
});
