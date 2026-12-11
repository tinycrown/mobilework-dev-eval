import assert from 'node:assert/strict';
import test from 'node:test';
import { flowStageNames, summarizeFlowMetrics } from '../src/flow-metrics.mjs';

const workspaceId = 'ws_metrics';
const sessionId = 'ses_metrics';
const operationId = 'op_' + 'a'.repeat(64);

function desktopTurn(index, changes = {}) {
  const submittedAt = 1000*index;
  return {index, status:'completed', sessionId, messageID:'msg_user_'+index, assistant_message_id:'msg_reply_'+index,
    submitted_at:submittedAt, desktop_submit_state:'settled', submit_request_id:'cdp_'+index,
    first_visible_observed_at:submittedAt+170, engine_terminal_observed_at:submittedAt+300,
    desktop_reply_readback:{status:'confirmed',assistant_id:'msg_reply_'+index,started_at:submittedAt+305,ended_at:submittedAt+450},
    ...changes};
}

function receipt(turn, changes = {}) {
  return {workspaceId, sessionId, messageID:turn.messageID, request_id:turn.submit_request_id, method:'POST',
    path:`/workspace/${workspaceId}/mobilecoder/session/${sessionId}/prompt_async`, http_status:204,
    operationId, operation_id_source:'response_header', started_at:turn.submitted_at+10,
    response_at:turn.submitted_at+60, ...changes};
}

test('flow metrics keep bound submit, renderer, engine and final-readback clocks separate', () => {
  const first = desktopTurn(1);
  const second = desktopTurn(2,{cdp_read_timeouts:2,first_visible_observed_at:2280});
  const third = desktopTurn(3,{status:'timeout',cdp_read_timeouts:7,
    desktop_reply_readback:{status:'timeout',assistant_id:'msg_reply_3',started_at:3305,ended_at:3905,reason:'readback-budget'}});
  const summary = summarizeFlowMetrics([{case_id:'SES-02',status:'timeout',workspaceId,started_at:800,ended_at:3905,
    workspace_network:[receipt(first),receipt(second,{response_at:2140}),receipt(third),
      receipt(first,{messageID:'unrelated',request_id:'other',response_at:1110})],
    desktop_stages:[{name:'renderer-workspace',status:'completed',elapsed_ms:20},
      {name:'engine-and-desktop-reply',status:'timeout',elapsed_ms:905}],
    desktop_recovery:{status:'recovered',initial_code:'CDP_CONNECTION_LOST',stage:'draft-route'},
    turns:[first,second,third]}]);
  const metrics = summary.cases[0];
  assert.equal(metrics.durationMs,3105);
  assert.deepEqual(metrics.desktopStages.map(stage=>[stage.name,stage.status,stage.durationMs]),[
    ['renderer-workspace','completed',20],['engine-and-desktop-reply','timeout',905]
  ]);
  assert.equal(metrics.cdp.connectionRecovery.status,'recovered');
  assert.equal(metrics.turns[0].ids.operationId,operationId);
  assert.deepEqual(Object.keys(metrics.turns[0].stages),flowStageNames);
  assert.deepEqual(Object.values(metrics.turns[0].stages).map(stage=>stage.durationMs),[60,170,300,150]);
  assert.deepEqual(metrics.turns[2].stages.engineTerminalToDesktopReadback,
    {status:'failed',durationMs:600,source:'desktop-readback-wait',reason:'readback-budget'});

  const group = summary.byChannel.desktop;
  assert.equal(group.turns,3);
  assert.deepEqual(group.stages.submitToAccepted,{measured:3,missing:0,failed:0,pending:0,notApplicable:0,
    samplesBySource:{'cdp-prompt-http-204':3},p50Ms:60,p95Ms:140});
  assert.equal(group.stages.engineTerminalToDesktopReadback.measured,2);
  assert.equal(group.stages.engineTerminalToDesktopReadback.failed,1);
  assert.equal(group.stages.engineTerminalToDesktopReadback.p95Ms,150);
  assert.deepEqual(group.cdp,{turnsWithTimeoutCount:3,turnsWithReadTimeouts:2,observedReadTimeouts:9});
});

test('missing, misbound and contemporaneous late timestamps do not become durations', () => {
  const late = desktopTurn(1,{first_visible_observed_at:undefined,engine_terminal_observed_at:1800,
    desktop_reply_readback:{status:'confirmed',assistant_id:'msg_reply_1',ended_at:1800,late_confirmed:true}});
  const mismatch = desktopTurn(2,{first_visible_observed_at:1999,
    desktop_reply_readback:{status:'confirmed',assistant_id:'msg_other',ended_at:2460}});
  const duplicate = desktopTurn(3);
  const wrongRequest = desktopTurn(4);
  const conflicting = desktopTurn(5);
  const {cases,byChannel} = summarizeFlowMetrics([{case_id:'SAMPLE',status:'completed',workspaceId,
    workspace_network:[receipt(late,{response_at:undefined}),receipt(mismatch),receipt(duplicate),
      receipt(duplicate,{request_id:'cdp_duplicate',response_at:3150}),receipt(wrongRequest,{request_id:'cdp_wrong'}),
      receipt(conflicting),receipt(conflicting,{request_id:'cdp_conflict',operationId:'op_'+'b'.repeat(64)})],
    turns:[late,mismatch,duplicate,wrongRequest,conflicting]}]);
  const [lateMetrics,mismatchMetrics,duplicateMetrics,wrongRequestMetrics,conflictingMetrics] = cases[0].turns;
  assert.equal(lateMetrics.stages.submitToAccepted.durationMs,null);
  assert.equal(lateMetrics.stages.submitToAccepted.reason,'response-timestamp-unavailable');
  assert.equal(lateMetrics.stages.submitToFirstVisible.durationMs,null);
  assert.equal(lateMetrics.stages.submitToEngineTerminal.source,'late-engine-terminal-poll');
  assert.equal(lateMetrics.stages.engineTerminalToDesktopReadback.durationMs,null);
  assert.equal(lateMetrics.stages.engineTerminalToDesktopReadback.reason,'terminal-first-observed-with-late-readback');
  assert.equal(mismatchMetrics.stages.submitToFirstVisible.reason,'reversed-timestamps');
  assert.equal(mismatchMetrics.stages.engineTerminalToDesktopReadback.reason,'assistant-id-mismatch');
  assert.equal(duplicateMetrics.stages.submitToAccepted.durationMs,60);
  assert.equal(duplicateMetrics.ids.requestId,duplicate.submit_request_id);
  assert.equal(wrongRequestMetrics.ids.requestId,null);
  assert.equal(conflictingMetrics.stages.submitToAccepted.status,'missing');
  assert.equal(byChannel.desktop.stages.submitToAccepted.measured,2);
});

test('local SDK and direct engine use their own timestamps and leave desktop-only stages inapplicable', () => {
  const local = {case_id:'FLOW-SESSION-LOOPBACK',status:'completed',transport:'local',workspaceId,
    turns:[{index:1,status:'completed',sessionId,messageID:'msg_local',assistant_message_id:'msg_local_reply',
      submitted_at:1100,promptAccepted:true,ended_at:1300}]};
  const direct = {case_id:'TEAM-CHECK',status:'completed',transport:'desktop',workspaceId,
    turns:[{index:1,status:'completed',sessionId,messageID:'msg_direct',assistant_message_id:'msg_direct_reply',
      submitted_at:1200,submit_channel:'desktop-loopback-engine',engine_terminal_verified_at:1400,
      engine_terminal_verified_assistant_id:'msg_direct_reply',
      engine_user_message_verified_at:1220,
      submission_receipt:{status:204,workspaceId,sessionId,messageID:'msg_direct',engineMessageObserved:true,
        operationId,operation_id_source:'response_header'}}]};
  direct.workspace_network = [receipt(direct.turns[0],{request_id:'irrelevant-cdp-request',operationId:'op_'+'b'.repeat(64)})];
  const {cases,byChannel} = summarizeFlowMetrics([local,direct,{case_id:'NEVER-STARTED',status:'blocked'}]);
  assert.deepEqual(cases.map(c=>c.turns.length),[1,1,0]);
  const [directTurn] = cases[1].turns;
  assert.equal(directTurn.ids.operationId,operationId);
  assert.equal(directTurn.ids.requestId,null);
  assert.equal(directTurn.stages.submitToAccepted.durationMs,null);
  assert.equal(directTurn.stages.submitToAccepted.source,'loopback-engine-http-204');
  for (const item of cases.slice(0,2)) {
    const [turn] = item.turns;
    assert.equal(turn.stages.submitToAccepted.reason,'response-timestamp-unavailable');
    assert.equal(turn.stages.submitToEngineTerminal.durationMs,200);
    assert.equal(turn.stages.submitToFirstVisible.status,'not-applicable');
    assert.equal(turn.stages.engineTerminalToDesktopReadback.status,'not-applicable');
    assert.equal(turn.cdp.observedReadTimeouts,null);
    assert.equal(byChannel[turn.channel].stages.submitToAccepted.p50Ms,null);
  }
});

test('direct operation evidence requires the original scope, persisted user and authoritative header', () => {
  const submission = {status:204,workspaceId,sessionId,messageID:'msg_direct',operationId,
    operation_id_source:'response_header',engineMessageObserved:true};
  const turn = {status:'completed',sessionId,messageID:'msg_direct',submit_channel:'desktop-loopback-engine',
    submitted_at:1200,engine_user_message_verified_at:1250,submission_receipt:submission};
  const candidates = [
    {submission_receipt:{...submission,workspaceId:'ws_foreign'}},
    {submission_receipt:{...submission,sessionId:'ses_foreign'}},
    {submission_receipt:{...submission,messageID:'msg_foreign'}},
    {submission_receipt:{...submission,status:200}},
    {submission_receipt:{...submission,engineMessageObserved:false}},
    {submission_receipt:{...submission,operation_id_source:'request_header'}},
    {submission_receipt:{...submission,operationId:'legacy'}},
    {engine_user_message_verified_at:undefined},
    {engine_user_message_verified_at:1199},
    {submission_correlation:'ambiguous-http'},
    {submission_receipt_mismatch:true},
    {desktop_submit_state:'not-submitted'},
  ];
  const {cases} = summarizeFlowMetrics([{case_id:'DIRECT',workspaceId,
    turns:candidates.map(change=>({...turn,...change}))},
    {case_id:'UNSCOPED',turns:[{...turn,submission_receipt:{...submission,workspaceId:undefined}}]}]);
  for (const result of cases.flatMap(item=>item.turns)) {
    assert.equal(result.ids.operationId,null);
    assert.equal(result.ids.requestId,null);
    assert.equal(result.stages.submitToAccepted.durationMs,null);
  }
  const [foreign] = cases[0].turns;
  assert.equal(foreign.stages.submitToAccepted.reason,'unique-prompt-204-unavailable');
  assert.equal(cases[0].turns[4].stages.submitToAccepted.reason,'response-timestamp-unavailable');
});

test('reports the observed deferral of the desktop user message separately from CDP read timeouts', () => {
  const {cases} = summarizeFlowMetrics([{case_id:'SAMPLE',workspaceId,turns:[
    desktopTurn(1,{desktop_confirmation_deferred_at:1200}),
    desktopTurn(2,{desktop_confirmation_deferred_at:1999}),
    desktopTurn(3,{submit_channel:'desktop-loopback-engine',desktop_confirmation_deferred_at:3300}),
  ]}]);
  const [deferred,reversed,direct] = cases[0].turns;
  assert.equal(deferred.cdp.userConfirmationDeferredAfterMs,200);
  assert.equal(deferred.cdp.observedReadTimeouts,0);
  assert.equal(reversed.cdp.userConfirmationDeferredAfterMs,undefined);
  assert.equal(direct.cdp.userConfirmationDeferredAfterMs,undefined);
});

test('per-turn usage keeps exact tool IDs and raw token counters without estimating a cache ratio', () => {
  const observed = desktopTurn(1,{
    tools:[{callId:'call_ok',status:'completed'},{callId:'call_ok',status:'completed'},
      {callId:'call_failed',status:'error',owner_sessionId:sessionId,owner_messageID:'msg_user_1'},
      {callId:'call_wrong',status:'completed',owner_messageID:'msg_other'}, {callId:'no_status'},
      {callId:'call_conflict',status:'running'},{callId:'call_conflict',status:'completed'}],
    steps:[{id:'msg_reply_1',model:'auto',provider:'mw-auto',tokens:{input:180,cache:{read:28480,write:0}}},
      {id:'msg_reply_2',modelCallId:'call_model',tokens:{input:0}}, {tokens:{input:10}}],
  });
  const {cases} = summarizeFlowMetrics([{case_id:'SAMPLE',status:'completed',turns:[observed,desktopTurn(2)]}]);
  const [first,second] = cases[0].turns;
  assert.deepEqual(first.toolCalls,{observedCount:2,byStatus:{completed:1,error:1},unboundEntries:2,ambiguousCalls:1});
  assert.deepEqual(first.modelUsage,[
    {assistantId:'msg_reply_1',modelCallId:null,provider:'mw-auto',model:'auto',input:180,cacheRead:28480,cacheWrite:0},
    {assistantId:'msg_reply_2',modelCallId:'call_model',provider:null,model:null,input:0,cacheRead:null,cacheWrite:null},
  ]);
  assert.equal(second.toolCalls.observedCount,null);
  assert.deepEqual(second.modelUsage,[]);
});
