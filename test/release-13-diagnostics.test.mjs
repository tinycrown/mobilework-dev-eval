import test from 'node:test';
import assert from 'node:assert/strict';
import {gradeCase,passesStrictCase} from '../src/grade.mjs';
import {streamIndex,summarizeModels} from '../src/model-streams.mjs';
import {modelBinding,chooseModel} from '../src/desktop-controls.mjs';
import {desktopDiagnostics} from '../src/desktop-diagnostics.mjs';
import {retainTranscriptStamp,retainedRead} from '../src/desktop-readback.mjs';
import {recentRegressions} from '../src/recent-regressions.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

test('FIL-01 accepts two independently labelled fields across DOM whitespace without accepting incorrect or ambiguous values',async()=>{
  const id={case_id:'FIL-01',run_id:'case'};
  const order='MW-TEST-021',due='2026-12-02';
  const job={...id,prompts:['query'],inputs:[],attachments:['task.txt'],expected:{oracle:{order,due}}};
  const turn={sessionId:'ses_1',messageID:'msg_1',status:'completed',index:1,tools:[{name:'read',callId:'c',input:{filePath:'task.txt'}}]};
  const row={...id,status:'completed',workspaceId:'ws_1',scenario_evidence:{in_draft:['task.txt']},turns:[turn]};
  const grade=async text=>{
    turn.visible_text=text;
    return (await gradeCase(job,row)).checks.find(c=>c.label==='工单号与截止日期').status;
  };
  assert.equal(await grade('工单号：'+order+' 截止日期：'+due),'passed');
  assert.equal(await grade('截止日期：'+due+'\n工单编号：'+order),'passed');
  assert.equal(await grade('工单号：MW-TEST-022 截止日期：'+due),'failed');
  assert.equal(await grade('工单号：'+order+' 截止日期：2026-12-03'),'failed');
  assert.notEqual(await grade('工单号：'+order+' 截止日期：'+due+' 工单号：MW-TEST-022'),'passed');
  assert.notEqual(await grade('不正确的工单号：'+order+' 截止日期：'+due),'passed');
});

test('retained read keeps exactly one original evaluation and preserves cancellation',async()=>{
  const t={};
  let n=0;
  const reply=await retainedRead(t,'accepted-user',async ms=>{
    n++;assert.equal(ms,35000);await sleep(20);return 'msg_A';
  },{softMs:1});
  assert.equal(reply,'msg_A');assert.equal(n,1);
  assert.equal(t.slow_dom_reads[0].status,'returned');
  const ctrl=new AbortController();
  await assert.rejects(retainedRead(t,'terminal-reply',async()=>{
    await sleep(10);ctrl.abort();ctrl.signal.throwIfAborted();
  },{softMs:1}),{name:'AbortError'});
  assert.equal(t.slow_dom_reads[1].status,'interrupted');
});

test('readback is scoped to the original route and both IDs, including late confirmation',()=>{
  const t={index:1,submitted_at:100,messageID:'u',assistant_message_id:'a',
    steps:[{id:'a',time:{completed:200},finish:'stop'}],
    desktop_reply_readback:{assistant_id:'a',status:'confirmed',late_confirmed:true,ended_at:530}};
  const report=()=>desktopDiagnostics([{turns:[t]}],{version:'MW-V1.3.0'});
  const s={route:'correct',id:'a',user:'u',dom_at:180,visible_at:210};
  for(const changed of [{id:'other'},{user:'other'},{route:'other'},{dom_at:1}]){
    retainTranscriptStamp(t,{...s,...changed},'correct','a');
    assert.equal(report().turns[0].readback.stopToDomMs,null);
  }
  retainTranscriptStamp(t,s,'correct','a');
  const r=report().turns[0].readback;
  assert.equal(r.stopToDomMs,-20);assert.equal(r.domToVisibleMs,30);assert.equal(r.domToConfirmationMs,350);
  assert.equal(r.recovered,true);
  assert.equal(report().operationHeader.observed,'unknown');
  assert.equal(t.first_visible_observed_at,undefined);
});

test('missing model option does not send, actual mismatch is independent from business',async()=>{
  const actions=[];
  await assert.rejects(chooseModel('glm',{act:(_,a)=>actions.push(a),read:()=>({selected:false,open:false,unique:false}),
    wait:async(fn,label)=>{const x=await fn();if(!x)throw Error(label);return x;}}),/唯一可用模型/);
  assert.deepEqual(actions,['open','close']);
  const t={model_control:{requested:'glm',verified_at:1},steps:[{model:'deepseek'}]};
  const row={status:'completed',grading:{business:'passed',evidence:'complete'},turns:[t]};
  assert.equal(modelBinding(t).status,'mismatch');assert.equal(passesStrictCase(row),false);
  t.steps[0].model='glm';assert.equal(passesStrictCase(row),true);
  t.steps.push({model:'other'});assert.equal(passesStrictCase(row),false);
  assert.equal(row.grading.business,'passed');
});

test('worker stream timings isolate requests, distinguish reasoning and text and reject ambiguous steps',()=>{
  const t={index:1,submitted_at:10,ended_at:400,sessionId:'s',messageID:'u',steps:[{model:'m',id:'a',time:{created:20,completed:350}}],
    tools:[{assistant_message_id:'a',time:{start:225}}]};
  const x=streamIndex([{case_id:'T',turns:[t]}]);
  const record=(at,message,attributes)=>x.ingest({timestamp:new Date(at).toISOString(),service:'llm',message,
    attributes:{sessionID:'s',messageID:'u',requestID:'r',agent:'build',...attributes}});
  record(50,'stream');record(51,'stream first chunk',{sessionID:'other',duration:1});
  record(100,'stream first chunk',{duration:50});
  record(125,'part.updated raw event',{messageID:'a',type:'reasoning'});
  record(145,'part.updated raw event',{messageID:'a',type:'text'});
  record(200,'stream completed',{duration:150,outputTokens:40});
  const [s]=x.finish().samples;
  assert.equal(s.firstChunkMs,50);assert.equal(s.firstPartMs,75);assert.equal(s.firstTextMs,95);
  assert.equal(s.toolWaitMs,25);
  assert.equal(summarizeModels([s])[0].approxTokensPerSecond,400);
  record(101,'stream first chunk',{duration:51});
  assert.equal(x.finish().samples[0].firstChunkMs,null);
  assert.equal(summarizeModels(x.finish().samples)[0].approxTokensPerSecond,null);
  t.steps.push({...t.steps[0],id:'duplicate'});assert.equal(x.finish().samples.length,0);
});

test('nine issue gates distinguish incomplete samples, numerical comparisons and missing evidence',()=>{
  const x=recentRegressions();
  assert.equal(x.report().length,9);assert.ok(x.report().every(r=>r.status==='insufficient'));
  x.send({net:{finished:10},steps:[{tag:'s3',sinceSend:23},{tag:'accept',sinceSend:50},
    {tag:'snapshot',sinceSend:60},{tag:'snapshotDone',sinceSend:85},{tag:'s5',sinceSend:90}],
    permission:[{toRendererMs:30,rendererToPlanMs:1,budgetToReplyMs:2,replyToHttpMs:3,httpToWorkerMs:4}]},'a');
  x.lifecycle([{phase:'before-delete',visible:4},{phase:'after-delete',t:5,visible:0,leases:0,coordinator:8,cache:9,branch:1,identity:1,head:1},
    {phase:'half-task-disposed',cache:7},{phase:'after-real-period',visible:0,leases:0,t:125000,cache:9,branch:7,identity:7,head:7}],'b');
  x.provider(['full-0','slice-0'].map(label=>({label,providerBytes:100,upstreamCalls:1})),'c');
  x.tools([{label:'ipc/normal/3072/0/16',ipcB:50,execute:12,next:14},
    {label:'tool/normal/16/32768/16',inputParts:2051,chars:1000,sdkChars:1010,parse:10,sdkParse:2}],'d');
  x.run({desktopDiagnostics:{turns:[{caseId:'T',turn:1,readback:{stopToDomMs:22,domToConfirmationMs:31}}]}},'e');
  assert.ok(x.report().every(r=>r.status==='observed'));
  const results=x.report({'MW-31':{createBodyToStep3Ms:10},'MW-39':{domToConfirmationMs:31}});
  assert.equal(results[0].status,'exceeded');assert.equal(results[0].failures[0].actual,13);
  assert.equal(results.at(-1).status,'within-budget');
  assert.equal(results[1].samples[0].metrics.rendererToPostMs,6);
  assert.equal(results[2].samples[0].metrics.rebuilt,2);
  assert.equal(results[3].samples[0].metrics.upstreamBytes,200);
  assert.equal(results[6].samples[0].metrics.branch,6);
  assert.throws(()=>x.report({'MW-39':{misspelled:1}}));
  const y=recentRegressions();
  y.run({diagnostics:{samples:[{diagnostics:{providers:[{view:'full',encodedBytes:14,status:200}]}}]}},'raw');
  assert.equal(y.report()[3].status,'insufficient');
});
