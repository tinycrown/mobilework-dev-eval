import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { exerciseDesktopJob, readSubmittedTurnDom, rendererWorkspaceState } from "../src/dev-turn.mjs";
import { desktopTransitionGuard, observeEngine, readEngineForPoll } from "../src/dev-observation.mjs";

const cdpTimeout=()=>Object.assign(Error("Timed out"),{code:"CDP_TIMEOUT",method:"Runtime.evaluate"});

test('renderer readiness confirms the bound local directory and service without returning account data',()=>{
  const origin='http://127.0.0.1:9000',route='#/workspace/ws_qa/session';
  const state={baseUrl:origin,connected:true,tokenPresent:true,selectedWorkspaceId:'ws_qa',
    workspaces:[{id:'ws_qa',path:'D:\\QA\\workspace',workspaceType:'local'},{id:'other',path:'D:\\private'}]};
  const probe=()=>runInNewContext('('+rendererWorkspaceState.toString()+')(...args)',{
    URL,location:{hash:route},window:{__openwork:{slice:()=>state}},args:['ws_qa','d:/qa/workspace',origin,route,true],
  });
  const verified=probe();
  assert.ok(verified.workspaceMatches && verified.sameOrigin && verified.bound && verified.connected);
  assert.doesNotMatch(JSON.stringify(verified),/private|:\\/);
  state.baseUrl='http://127.0.0.1:9001';
  state.selectedSessionId='ses_other';
  assert.equal(probe().sameOrigin,false);
  assert.equal(probe().bound,false);
});

async function desktopFixture(t,{posts=[],stopBeforeUser=false,engineTimeouts=0,userVisible,rejectFollowup=false,
  terminalOnFirstRead=false,jobTimeoutSec=3,visualReply,engineReply,readinessTimeout=false,submitError,caseSignal,
  prompt="请回复收到\n并保留编号。",insertedText=text=>text}={}){
  const folder=await mkdtemp(path.join(tmpdir(),"mw-reply-observation-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const row={turns:[]}, ws={id:"ws_qa"}, sid="ses_qa";
  const prompts=rejectFollowup ? [prompt,"只回编号。"] : [prompt];
  const network=[],checkpoints=[],inputCommands=[];
  let reconcileSubmission;
  let draft="", submits=0, userReads=0, visualReads=0, engineReads=0, readinessReads=0;
  const readRecoveries=[];
  const editor={
    get innerText(){return draft;},
    get textContent(){return draft;},
    getAttribute(){return null;},
    querySelector(){return null;},
    focus(){document.activeElement=this;},
  };
  function recordPost(request){
    const startedAt=Date.now();
    const entry={method:"POST",workspaceId:ws.id,sessionId:sid,messageID:"msg_qa",
      path:"/workspace/ws_qa/mobilecoder/session/ses_qa/prompt_async",request_id:"request",http_status:204,
      started_at:startedAt,response_at:startedAt+50,...request};
    network.push(entry);
    return entry;
  }
  function recordCreation(request){
    const entry={method:"POST",workspaceId:ws.id,path:"/workspace/ws_qa/mobilecoder/session",
      request_id:"create-request",started_at:Date.now(),...request};
    network.push(entry);
    return entry;
  }
  const sendButton={click(){
    assert.equal(draft,prompts[submits].replace(/\r\n/g,"\n"));
    submits++;
    draft="";
    if(submits===2 && rejectFollowup)return;
    for(const request of posts)recordPost(request);
  }};
  const document={activeElement:null,querySelector(selector){
    if(selector==='[contenteditable="true"][data-lexical-editor="true"]')return editor;
    if(selector==='button[aria-label="运行任务"]:not(:disabled)')return sendButton;
    throw Error("Unexpected fixture selector: "+selector);
  }};
  const dom={document,location:{hash:"#/workspace/ws_qa/session"}};
  const client={async recoverReadOnly(error){readRecoveries.push(error);return false;},async send(method,params){
    if(method==="Input.insertText"){
      inputCommands.push(params.text);
      draft+=insertedText(params.text);
      return {};
    }
    assert.equal(method,"Runtime.evaluate");
    const {expression}=params;
    let value=true;
    if(expression.includes('getAttribute("aria-readonly")!=="true"') && ++readinessReads===1 && readinessTimeout)
      throw cdpTimeout();
    const previousSubmits=submits;
    if(expression.includes("el.focus()") || expression.includes("function draftTextOrSubmit(") ||
        expression.includes("s=>document.activeElement===document.querySelector(s)"))
      value=runInNewContext(expression,dom);
    if(submitError && submits>previousSubmits)throw submitError;
    if(expression.includes("modelRejected:"))value={users:submits?["msg_qa"]:[],modelRejected:false};
    if(expression.includes("!prior.includes")){
      if(++userReads===1)throw cdpTimeout();
      if(stopBeforeUser)throw Object.assign(Error("renderer disconnected before desktop user confirmation"),
        {code:"CDP_CONNECTION_LOST",method:"Runtime.evaluate"});
      const visible=userVisible?.(userReads,recordPost,recordCreation)??true;
      dom.location.hash="#/workspace/ws_qa/session/"+sid;
      value=submits===2 && rejectFollowup
        ? {route:dom.location.hash,rejected:true,state:"user-not-visible"}
        : typeof visible==="object" ? visible :
          {id:visible?"msg_qa":undefined,route:dom.location.hash,state:visible?"matched":"user-not-visible"};
    }
    if(expression.includes(".markdown-content.prose")){
      visualReads++;
      if(visualReply){
        const assistantId=/\}\)\("([^"]+)"/.exec(expression)?.[1];
        value=visualReply({attempt:visualReads,assistantId,engineReads});
      }else{
        if(visualReads===1)throw cdpTimeout();
        value={text:"收到",stopped:true};
      }
    }
    return {result:{value}};
  }};
  const save=async()=>{};
  const run=()=>exerciseDesktopJob({
    job:{prompts,attachments:[],permission_mode:"full",output_dir:folder,timeout_s:jobTimeoutSec},
    row,ws,client,signal:caseSignal??AbortSignal.timeout(5000),save,network,
    registerSubmissionObserver:reconcile=>{reconcileSubmission=reconcile;},
    onCheckpoint:async stage=>checkpoints.push(stage),
    readEngine:async (route,signal)=>{
      assert.equal(route,"/session/"+sid+"/message");
      engineReads++;
      if(engineReads<=engineTimeouts)throw Object.assign(Error("读取消息超时"),
        engineReads===1?{code:"WORKSPACE_REQUEST_TIMEOUT"}:{httpStatus:408});
      const complete=engineReads>engineTimeouts+1 || stopBeforeUser || terminalOnFirstRead;
      if(stopBeforeUser){
        assert(signal && !signal.aborted);
        assert(!checkpoints.includes("user-message-observed"));
      }
      const assistant={info:{role:"assistant",sessionID:sid,parentID:"msg_qa",id:"msg_answer",time:{completed:complete?42:null},
        finish:complete?"stop":null},parts:complete?[{type:"text",text:"收到"}]:[]};
      const data=[{info:{role:"user",sessionID:sid,id:"msg_qa"},parts:[]},
        engineReply?.(engineReads,assistant)??assistant];
      await observeEngine(data,row.turns[0],save,folder);
      return data;
    },
  });
  return {row,folder,run,checkpoints,inputCommands,recordPost,recordCreation,reconcileSubmission:()=>reconcileSubmission?.(),
    readRecoveries,get submits(){return submits;},get engineReads(){return engineReads;},
    get readinessReads(){return readinessReads;},
    get visualReads(){return visualReads;}};
}

test("inputs a long multiline prompt with its original blank lines, whitespace and final newline", async t => {
  const lines=["题目："+ "正文".repeat(600),"","  保留缩进","方案 A","方案 B",""];
  const text=lines.join("\n");
  const fixture=await desktopFixture(t,{prompt:lines.join("\r\n")});
  await fixture.run();
  assert.deepEqual(fixture.inputCommands,[text]);
  assert.equal(fixture.submits,1);
  assert.deepEqual(fixture.row.turns[0].draft_check,{
    matches:true,expected_chars:text.length,observed_chars:text.length,
    expected_line_breaks:5,observed_line_breaks:5
  });
});

test("does not send when the editor drops the submitted draft's line breaks", async t => {
  const fixture=await desktopFixture(t,{insertedText:text=>text.replace(/\n/g,"")});
  await assert.rejects(fixture.run(),/本题输入框文本或换行与题面不符/);
  assert.equal(fixture.inputCommands.length,1);
  assert.equal(fixture.submits,0);
  assert.equal(fixture.row.turns[0].draft_check.expected_line_breaks,1);
  assert.equal(fixture.row.turns[0].draft_check.observed_line_breaks,0);
  assert.equal(fixture.row.turns[0].submitted_at,undefined);
});

test("retries timing out engine reads and slow desktop observations without submitting again", async t => {
  const fixture=await desktopFixture(t,{engineTimeouts:2});
  const {row}=fixture;
  await fixture.run();
  assert.equal(fixture.submits,1);
  assert.equal(fixture.engineReads,5);
  assert.equal(row.turns[0].engine_poll_timeouts,2);
  assert.equal(row.turns[0].last_engine_poll_timeout.httpStatus,408);
  assert.equal(row.turns[0].cdp_read_timeouts,2);
  assert.equal(row.turns[0].status,"completed");
  assert.equal(row.turns[0].visible_text,"收到");
});

test("engine observation propagates authorization errors instead of polling again", async () => {
  const error = Object.assign(new Error("forbidden"), { httpStatus: 403 });
  const signal = new AbortController().signal;
  await assert.rejects(readEngineForPoll(async () => { throw error; }, "/session/ses_qa/message",
    signal, {}, async () => assert.fail("an authorization error is not a retryable receipt")), caught => caught === error);
});

test("the accepted request anchors an engine receipt before unavailable desktop confirmation", async t => {
  const fixture=await desktopFixture(t,{stopBeforeUser:true,posts:[
    {method:"OPTIONS"}, {workspaceId:"another-workspace"}, {messageID:undefined}, {},
  ]});
  await assert.rejects(fixture.run(),/renderer disconnected before desktop user confirmation/);
  assert.equal(fixture.submits,1);
  assert(fixture.engineReads>=1);
  const [turn]=fixture.row.turns;
  assert.equal(turn.submission_correlation,"http");
  assert.equal(turn.desktop_user_message_observed_at,undefined);
  assert.equal(turn.status,"running");
  assert.deepEqual(fixture.checkpoints,["workspace-ready","send-clicked"]);
  assert.ok(turn.engine_user_message_observed_at);
  assert.ok(turn.engine_terminal_observed_at);
  const stages=fixture.row.desktop_stages;
  assert.deepEqual(stages.slice(-3).map(({name,status})=>[name,status]),[
    ["submit-action","completed"], ["http-acceptance","completed"], ["desktop-user-message","failed"],
  ]);
  assert.equal(stages.at(-2).elapsed_ms,Math.round(turn.submission_http_response_at-turn.submitted_at));
  assert(stages.every(stage=>Object.keys(stage).sort().join(",")==="elapsed_ms,name,status"));
  const receipt=JSON.parse(await readFile(path.join(fixture.folder,turn.engine_receipt),"utf8"));
  assert.equal(receipt.messageID,"msg_qa");
  assert.equal(receipt.sessionId,"ses_qa");
  assert.equal(receipt.messages.at(-1).finish,"stop");
});

test("matching desktop confirmation preserves the earlier HTTP correlation", async t => {
  const operationId="op_"+"a".repeat(64);
  const fixture=await desktopFixture(t,{posts:[
    {operationId:"legacy",operation_id_source:"request_header"},
    {request_id:"server-receipt",operationId,operation_id_source:"response_header"},
  ]});
  await fixture.run();
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(turn.submit_request_id,"server-receipt");
  assert.equal(turn.submission_correlation,"http+dom");
  assert.equal(turn.operationId,operationId);
  assert.equal(turn.operation_id_source,"response_header");
  assert.ok(turn.desktop_user_message_observed_at);
  assert.ok(turn.engine_user_message_observed_at<=turn.desktop_user_message_observed_at);
  assert.equal(turn.status,"completed");
  assert.equal(fixture.checkpoints.at(-1),"user-message-observed");
});

test("a timely receipt discovered after the checkpoint preserves the window for the visible user message", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const acceptedAt=startedAt+51586;
  const fixture=await desktopFixture(t,{
    userVisible(read,recordPost){
      if(read===2){
        t.mock.timers.setTime(startedAt+63000);
        recordPost({started_at:startedAt+51000,response_at:acceptedAt,operationId:"server-receipt",operation_id_source:"response_header"});
        return false;
      }
      t.mock.timers.setTime(startedAt+65000);
      return true;
    },
  });
  await fixture.run();
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(turn.submission_http_response_at,acceptedAt);
  assert.equal(turn.submission_late_receipt_at,undefined);
  assert.equal(turn.operationId,"server-receipt");
  assert.equal(turn.desktop_user_message_observed_at,startedAt+65000);
  assert.equal(turn.status,"completed");
});

test("observes a late first-send 204 across session creation and the same pending prompt", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const acceptedAt=startedAt+74717;
  const operationId="op_"+"d".repeat(64);
  let creation,prompt;
  const fixture=await desktopFixture(t,{
    userVisible(read,recordPost,recordCreation){
      if(read===2){
        t.mock.timers.setTime(startedAt+61000);
        creation=recordCreation({started_at:startedAt+59400});
        return false;
      }
      if(read===3){
        t.mock.timers.setTime(startedAt+70000);
        Object.assign(creation,{http_status:200,response_at:startedAt+69500,finished_at:startedAt+69600});
        return false;
      }
      if(read===4){
        t.mock.timers.setTime(startedAt+72000);
        prompt=recordPost({started_at:startedAt+71000,http_status:undefined,response_at:undefined});
        return false;
      }
      if(read===5){
        t.mock.timers.setTime(startedAt+75100);
        Object.assign(prompt,{http_status:204,response_at:acceptedAt,operationId,
          operation_id_source:"response_header",error:"net::ERR_ABORTED"});
        return false;
      }
      return true;
    },
  });
  await fixture.run();
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(turn.desktop_submit_state,"settled");
  assert.equal(turn.submission_wait_checkpoint_at,startedAt+60000);
  assert.equal(turn.submission_late_receipt_at,acceptedAt);
  assert.equal(turn.submission_http_response_at,acceptedAt);
  assert.equal(turn.operationId,operationId);
  assert.equal(turn.operation_id_source,"response_header");
  assert.equal(turn.submission_correlation,"http+dom");
  assert.deepEqual(turn.create_session_http,{request_id:"create-request",started_at:startedAt+59400,
    http_status:200,response_at:startedAt+69500});
  assert.equal(fixture.row.desktop_stages.find(stage=>stage.name==="http-acceptance").elapsed_ms,74717);
});

test("remaining case time without an owned request does not bind foreign or preflight traffic", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const controller=new AbortController();
  const reason=Error("case deadline");
  const fixture=await desktopFixture(t,{
    caseSignal:controller.signal,
    userVisible(read,recordPost,recordCreation){
      if(read===2){
        t.mock.timers.setTime(startedAt+61000);
        recordCreation({method:"OPTIONS"});
        recordCreation({workspaceId:"ws_other",path:"/workspace/ws_other/mobilecoder/session"});
        recordPost({path:"/workspace/ws_qa/mobilecoder/session/ses_other/prompt_async"});
      }else{
        controller.abort(reason);
      }
      return false;
    },
  });
  await assert.rejects(fixture.run(),error=>error===reason||error.cause===reason);
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(turn.desktop_submit_state,"attempted");
  assert.equal(turn.submission_wait_checkpoint_at,startedAt+60000);
  assert.equal(turn.operationId,null);
  assert.equal(turn.create_session_http,undefined);
  assert.equal(turn.sessionId,undefined);
  assert.equal(fixture.engineReads,0);
});

test("owned creation waits through the checkpoint only while the parent case is live", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const controller=new AbortController();
  const reason=Error("case deadline");
  const fixture=await desktopFixture(t,{
    caseSignal:controller.signal,
    userVisible(read,recordPost,recordCreation){
      if(read===2){
        t.mock.timers.setTime(startedAt+61000);
        recordCreation();
      }else{
        controller.abort(reason);
      }
      return false;
    },
  });
  await assert.rejects(fixture.run(),error=>error===reason||error.cause===reason);
  assert.equal(fixture.submits,1);
  assert.equal(fixture.row.turns[0].desktop_submit_state,"attempted");
  assert.equal(fixture.row.turns[0].submission_wait_checkpoint_at,startedAt+60000);
  assert.equal(fixture.row.turns[0].create_session_http.http_status,null);
});

test("cleanup reconciles a captured 204 after the original submit transport error", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const submitError=cdpTimeout();
  const fixture=await desktopFixture(t,{submitError});
  await assert.rejects(fixture.run(),error=>error===submitError);
  t.mock.timers.setTime(startedAt+75000);
  fixture.recordCreation({started_at:startedAt+60000,response_at:startedAt+69000,http_status:200});
  fixture.recordPost({started_at:startedAt+71000,response_at:startedAt+74000,
    operationId:"request-only",operation_id_source:"request_header"});
  fixture.reconcileSubmission();
  assert.equal(fixture.submits,1);
  const [turn]=fixture.row.turns;
  assert.equal(turn.desktop_submit_state,"attempted");
  assert.equal(turn.submission_correlation,"http");
  assert.equal(turn.operation_id_source,"request_header");
  assert.equal(turn.submission_late_receipt_at,startedAt+74000);
  assert.equal(turn.submission_wait_checkpoint_at,startedAt+60000);
  assert.equal(turn.desktop_user_message_observed_at,undefined);
});

test("conflicting accepted message IDs do not start provisional engine observation", async t => {
  const fixture=await desktopFixture(t,{stopBeforeUser:true,posts:[{}, {messageID:"msg_other"}]});
  await assert.rejects(fixture.run(),/renderer disconnected before desktop user confirmation/);
  assert.equal(fixture.submits,1);
  assert.equal(fixture.engineReads,0);
  assert.equal(fixture.row.turns[0].submission_correlation,"ambiguous-http");
  assert.equal(fixture.row.turns[0].messageID,undefined);
  assert.deepEqual(fixture.row.desktop_stages.at(-2),{name:"http-acceptance",status:"unverified",elapsed_ms:null});
});

test("a new first-send workspace preparation error ends the attempt before session creation", async t => {
  const fixture=await desktopFixture(t,{userVisible:()=>({
    route:"#/workspace/ws_qa/session",preparationFailed:true,state:"user-not-visible",
  })});
  await assert.rejects(fixture.run(),{code:"DESKTOP_WORKSPACE_PREPARATION_FAILED",blocked:true});
  const [turn]=fixture.row.turns;
  assert.equal(turn.desktop_submit_state,"not-submitted");
  assert.equal(turn.desktop_rejection.stage,"before-session-create");
  assert.equal(fixture.submits,1);
  assert.equal(fixture.engineReads,0);
});

test("a new composer model rejection ends the follow-up before an HTTP submission", async t => {
  const fixture=await desktopFixture(t,{posts:[{}],rejectFollowup:true});
  await assert.rejects(fixture.run(),error=>error.blocked && error.code==="MW104030002");
  assert.equal(fixture.submits,2);
  const [first,second]=fixture.row.turns;
  assert.equal(first.status,"completed");
  assert.equal(second.submission_http_status,undefined);
  assert.equal(second.desktop_submit_state,"not-submitted");
  assert.equal(second.desktop_rejection.code,"MW104030002");
  assert.equal(second.desktop_rejection.stage,"before-http");
});

test("an exact completed engine turn can wait for the desktop even without an operation ID", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const fixture=await desktopFixture(t,{
    posts:[{response_at:startedAt+50000}],
    terminalOnFirstRead:true,jobTimeoutSec:180,
    userVisible(read){
      if(read===2){
        t.mock.timers.setTime(startedAt+112000);
        throw cdpTimeout();
      }
      if(read===3){
        t.mock.timers.setTime(startedAt+114000);
        return false;
      }
      t.mock.timers.setTime(startedAt+116000);
      return true;
    },
  });
  await fixture.run();
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(turn.desktop_confirmation_deferred_at,startedAt+112000);
  assert.equal(turn.desktop_user_message_observed_at,startedAt+116000);
  assert.equal(turn.status,"completed");
  assert.equal(turn.operationId,null);
});

test("an accepted terminal turn does not extend desktop probing on a different workspace", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const fixture=await desktopFixture(t,{
    posts:[{response_at:startedAt+50000,operationId:"op_"+"b".repeat(64),operation_id_source:"response_header"}],
    terminalOnFirstRead:true,jobTimeoutSec:180,
    userVisible(){
      t.mock.timers.setTime(startedAt+112000);
      return {route:"#/workspace/ws_other/session",state:"other-route"};
    },
  });
  await assert.rejects(fixture.run(),{code:"DESKTOP_USER_MESSAGE_TIMEOUT"});
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.ok(turn.engine_terminal_observed_at);
  assert.equal(turn.desktop_confirmation_deferred_at,undefined);
  assert.equal(turn.desktop_user_message_observed_at,undefined);
});

test("keeps the exact engine terminal while polling the desktop and revalidates before completion", async t => {
  const fixture=await desktopFixture(t,{terminalOnFirstRead:true,visualReply({attempt,assistantId,engineReads}){
    assert.equal(assistantId,"msg_answer");
    assert.equal(engineReads,1);
    if(attempt<=3)throw cdpTimeout();
    return {text:"收到",stopped:true};
  }});
  await fixture.run();
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(fixture.visualReads,4);
  assert.equal(fixture.engineReads,2);
  assert.equal(turn.engine_reply_reads,2);
  assert.equal(turn.cdp_read_timeouts,4);
  assert.equal(turn.status,"completed");
  assert.equal(turn.desktop_reply_readback.status,"confirmed");
});

test("settled engine evidence survives an independently timed-out desktop reply", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const fixture=await desktopFixture(t,{
    posts:[{}],terminalOnFirstRead:true,jobTimeoutSec:180,
    visualReply({attempt,assistantId}){
      assert.equal(assistantId,"msg_answer");
      if(attempt===1){
        t.mock.timers.setTime(startedAt+48000);
        throw cdpTimeout();
      }
      t.mock.timers.setTime(startedAt+61000);
      return {text:"收到",stopped:true};
    },
  });
  await assert.rejects(fixture.run(),{name:"TimeoutError",code:"DESKTOP_REPLY_READBACK_TIMEOUT"});
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(fixture.visualReads,2);
  assert.equal(turn.engine_reply_reads,1);
  assert.equal(turn.submission_http_status,204);
  assert.equal(turn.engine_terminal_observed_at,startedAt);
  assert.equal(turn.engine_receipt,"turns/01-engine.json");
  assert.equal(turn.text,"收到");
  assert.equal(turn.first_visible_observed_at,undefined);
  assert.equal(fixture.row.desktop_stages.at(-1).status,"timeout");
  assert.equal(turn.desktop_reply_readback.status,"timeout");
  assert.equal(turn.desktop_reply_readback.reason,"readback-budget");
  assert.equal(turn.desktop_reply_readback.budget_ms,60000);
  assert.equal(turn.desktop_reply_readback.ended_at,startedAt+61000);
  assert.equal(desktopTransitionGuard(fixture.row.turns,fixture.row),null);
});

test("the enclosing case deadline takes precedence over the terminal readback deadline", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const controller=new AbortController();
  const reason=new DOMException("case deadline","TimeoutError");
  const fixture=await desktopFixture(t,{
    posts:[{}],terminalOnFirstRead:true,jobTimeoutSec:180,caseSignal:controller.signal,
    visualReply(){
      t.mock.timers.setTime(startedAt+61000);
      controller.abort(reason);
      throw cdpTimeout();
    },
  });
  await assert.rejects(fixture.run(),error=>error===reason);
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(fixture.visualReads,1);
  assert.equal(turn.desktop_reply_readback.status,"timeout");
  assert.equal(turn.desktop_reply_readback.reason,"case-deadline");
  assert.equal(turn.engine_receipt,"turns/01-engine.json");
  assert.equal(desktopTransitionGuard(fixture.row.turns,fixture.row),null);
});

test("visible partial output does not trigger repeated desktop reads while the same assistant is still running", async t => {
  const desktopReads=[];
  const fixture=await desktopFixture(t,{
    engineReply(read,reply){
      if(read>=4)return reply;
      return {...reply,info:{...reply.info,time:{},finish:null},parts:[{type:"text",text:"处理中"}]};
    },
    visualReply({engineReads}){
      desktopReads.push(engineReads);
      return engineReads<4?{text:"处理中",stopped:false}:{text:"收到",stopped:true};
    },
  });
  await fixture.run();
  assert.deepEqual(desktopReads,[1,4]);
  assert.equal(fixture.engineReads,5);
  assert.equal(fixture.row.turns[0].visible_text,"收到");
  assert.equal(fixture.submits,1);
});

test("a changed terminal assistant needs another exact desktop observation", async t => {
  const observedIds=[];
  const fixture=await desktopFixture(t,{terminalOnFirstRead:true,
    engineReply(read,reply){
      if(read===1)return reply;
      return {...reply,info:{...reply.info,id:"msg_replacement"},parts:[{type:"text",text:"更正"}]};
    },
    visualReply({assistantId}){
      observedIds.push(assistantId);
      return {text:assistantId==="msg_replacement"?"更正":"收到",stopped:true};
    },
  });
  await fixture.run();
  const [turn]=fixture.row.turns;
  assert.deepEqual(observedIds,["msg_answer","msg_replacement"]);
  assert.equal(fixture.submits,1);
  assert.equal(fixture.engineReads,3);
  assert.equal(turn.assistant_message_id,"msg_replacement");
  assert.equal(turn.visible_text,"更正");
});

test("a read-only draft check can recover while a timed-out submit action never clicks again", async t => {
  const submitError=cdpTimeout();
  const fixture=await desktopFixture(t,{readinessTimeout:true,submitError,posts:[{operationId:"op_"+"c".repeat(64),
    operation_id_source:"response_header"}]});
  await assert.rejects(fixture.run(),error=>error===submitError);
  assert.equal(fixture.readinessReads,2);
  assert.equal(fixture.readRecoveries.length,1);
  assert.notEqual(fixture.readRecoveries[0],submitError);
  assert.equal(fixture.submits,1);
  assert.deepEqual(fixture.checkpoints,["workspace-ready"]);
  assert.equal(fixture.row.turns[0].desktop_submit_action_returned_at,undefined);
  assert.deepEqual(fixture.row.desktop_stages.at(-1)?.name,"submit-action");
  assert.equal(fixture.row.desktop_stages.at(-1)?.status,"timeout");
});

test("fatal connection errors and cancellation still end post-submit observation", async () => {
  const abort=new AbortController();
  const client={async send(){throw Error("CDP 连接已断开");}};
  await assert.rejects(readSubmittedTurnDom(client,abort.signal,{},()=>null),/CDP 连接已断开/);
  const reason=Error("case deadline");
  client.send=async()=>{abort.abort(reason);throw cdpTimeout();};
  await assert.rejects(readSubmittedTurnDom(client,abort.signal,{},()=>null),e=>e===reason);
});
