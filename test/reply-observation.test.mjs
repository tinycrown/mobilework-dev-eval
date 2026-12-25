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

async function desktopFixture(t,{posts=[],followupPosts=posts,stopBeforeUser=false,engineTimeouts=0,userVisible,rejectFollowup=false,
  terminalOnFirstRead=false,userReadDelay=0,jobTimeoutSec=3,visualReply,engineReply,syntheticBlock=false,readinessTimeout=false,submitError,caseSignal,workerFailure,
  prompt="请回复收到\n并保留编号。",followupPrompt,insertedText=text=>text,sidebarRowAfter=1,preparationAlerts,resendFollowup}={}){
  const folder=await mkdtemp(path.join(tmpdir(),"mw-reply-observation-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const row={turns:[]}, ws={id:"ws_qa"}, sid="ses_qa";
  const prompts=followupPrompt ? [prompt,followupPrompt] : rejectFollowup ? [prompt,"只回编号。"] : [prompt];
  const network=[],checkpoints=[],inputCommands=[];
  const messageIdForTurn=index=>index===1?"msg_qa":index===3?"msg_followup_resend":"msg_followup";
  let reconcileSubmission;
  let draft="", submits=0, userReads=0, visualReads=0, engineReads=0, readinessReads=0, sidebarReads=0;
  let disconnected=false;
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
    const entry={method:"POST",workspaceId:ws.id,sessionId:sid,messageID:messageIdForTurn(submits),
      path:"/workspace/ws_qa/mobilecoder/session/ses_qa/prompt_async",request_id:submits===1?"request":"request-"+submits,http_status:204,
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
    if(submits===2 && (rejectFollowup || (resendFollowup && resendFollowup!=="http-in-flight")))return;
    for(const request of submits===1 ? posts : followupPosts)recordPost(request);
  }};
  const document={activeElement:null,querySelector(selector){
    if(selector==='[contenteditable="true"][data-lexical-editor="true"]')return editor;
    if(selector==='button[aria-label="运行任务"]:not(:disabled)')return sendButton;
    throw Error("Unexpected fixture selector: "+selector);
  },querySelectorAll(selector){
    assert.equal(selector,'[data-mw-unsubmitted-prompt]');
    if(!resendFollowup || (submits!==2 && !(submits===3 && ["twice","late-retry"].includes(resendFollowup))))return [];
    const button={getClientRects:()=>[{}],closest:()=>null,click(){
      submits++;
      if(resendFollowup==="twice" || resendFollowup==="late-retry")return;
      recordPost({operationId:"op_"+"e".repeat(64),operation_id_source:"response_header"});
    }};
    return [{getClientRects:()=>[{}],closest:()=>null,getAttribute:()=>messageIdForTurn(submits),
      querySelectorAll:()=>[button]}];
  }};
  const dom={document,location:{hash:"#/workspace/ws_qa/session"}};
  function readPreparationDom(expression,phase){
    const config=preparationAlerts(phase);
    const alerts=(config.titles??[]).map(title=>({
      getClientRects:()=>config.hidden?[]:[{}],
      closest:()=>null,
      getAttribute:name=>config.attributes?.[name]??null,
      querySelector:selector=>selector==="h1"?{innerText:title}:selector==="p"?{innerText:config.message??""}:null,
    }));
    return runInNewContext(expression,{
      location:{hash:config.route??dom.location.hash},
      localStorage:{getItem:()=>config.workspace??ws.id},
      document:{querySelectorAll:selector=>selector.includes('[role="progressbar"]')&&!config.running?alerts:[]},
    });
  }
  const client={async recoverReadOnly(error,_signal,scope){
    readRecoveries.push(error);
    return resendFollowup==="disconnect" && error.code==='CDP_CONNECTION_LOST' && scope?.afterSubmit===true;
  },async send(method,params){
    if(method==="Input.insertText"){
      inputCommands.push(params.text);
      draft+=insertedText(params.text);
      return {};
    }
    assert.equal(method,"Runtime.evaluate");
    const {expression}=params;
    let value=true;
    if(expression.includes('id=>!!document.getElementById(id)'))value=++sidebarReads>=sidebarRowAfter;
    if(expression.includes('getAttribute("aria-readonly")!=="true"') && ++readinessReads===1 && readinessTimeout)
      throw cdpTimeout();
    const previousSubmits=submits;
    if(expression.includes("el.focus()") || expression.includes("function draftTextOrSubmit(") ||
        expression.includes("s=>document.activeElement===document.querySelector(s)"))
      value=runInNewContext(expression,dom);
    if(submitError && submits>previousSubmits)throw submitError;
    if(expression.includes("modelRejected:"))value=preparationAlerts ? readPreparationDom(expression,0)
      : {users:submits?["msg_qa"]:[],modelRejected:false};
    if(expression.includes("function unsubmittedResendButton(") && !expression.includes("modelRejected:")){
      value=runInNewContext(expression,dom);
    }
    if(expression.includes("!prior.includes")){
      if(++userReads===1){
        if(!userReadDelay)throw cdpTimeout();
        assert.ok(params.timeout>userReadDelay);
        await new Promise(resolve=>setTimeout(resolve,userReadDelay));
      }
      if(resendFollowup==="disconnect" && submits===2 && !disconnected){
        disconnected=true;
        throw Object.assign(Error("续问时 CDP 连接中断"),{code:"CDP_CONNECTION_LOST"});
      }
      if(stopBeforeUser)throw Object.assign(Error("renderer disconnected before desktop user confirmation"),
        {code:"CDP_CONNECTION_LOST",method:"Runtime.evaluate"});
      const visible=userVisible?.(userReads,recordPost,recordCreation)??true;
      dom.location.hash="#/workspace/ws_qa/session/"+sid;
      value=preparationAlerts ? readPreparationDom(expression,userReads) : submits===2 && rejectFollowup
        ? {route:dom.location.hash,rejected:true,state:"user-not-visible"}
        : typeof visible==="object" ? visible :
          {id:visible?messageIdForTurn(submits):undefined,route:dom.location.hash,state:visible?"matched":"user-not-visible"};
    }
    if(expression.includes('.markdown-content.prose') && !expression.includes('function watchTranscript(')){
      visualReads++;
      if(visualReply){
        const assistantId=/\}\)\("([^"]+)"/.exec(expression)?.[1];
        value=visualReply({attempt:visualReads,assistantId,engineReads});
      }else{
        if(visualReads===1)throw cdpTimeout();
        value={text:"收到",stopped:true};
      }
    }
    if(syntheticBlock && expression.includes("ids.syntheticAssistant")){
      value=runInNewContext(expression,{location:dom.location,document:{querySelectorAll:selector=>[{
        dataset:{messageId:selector.includes('data-message-role="user"')?"msg_qa":"msg_block"},
        innerText:"【MobileWorkGuard 安全拦截】 MB01",getClientRects:()=>[{}],closest:()=>null,
      }]}});
    }
    if(workerFailure && expression.includes('function failureSurface(')){
      value={stopped:true,failure:{code:'MW103050001',identity:'sessionFailed',resend:true}};
    }
    return {result:{value}};
  }};
  const save=async()=>{};
  const run=()=>exerciseDesktopJob({
    job:{prompts,attachments:[],permission_mode:"full",output_dir:folder,timeout_s:jobTimeoutSec},
    row,ws,client,signal:caseSignal??AbortSignal.timeout(5000),save,network,
    readFailure:workerFailure,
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
      const current=row.turns.at(-1);
      const messageId=messageIdForTurn(submits);
      const assistant={info:{role:"assistant",sessionID:sid,parentID:messageId,id:current.index===1?"msg_answer":"msg_answer_followup",
        time:{completed:complete?42:null},finish:complete?"stop":null},parts:complete?[{type:"text",text:"收到"}]:[]};
      if(submits===3 && resendFollowup==="late-retry" && !network.some(n=>n.messageID===messageId) && current.messageID)
        recordPost({operationId:"op_"+"e".repeat(64),operation_id_source:"response_header"});
      const data=(submits===2 && resendFollowup && !["persisted","http-in-flight"].includes(resendFollowup)) ||
          (submits===3 && (resendFollowup==="twice" || (resendFollowup==="late-retry" && !current.messageID)))
        ? [{info:{role:"user",sessionID:sid,id:"msg_qa"},parts:[]}]
        : [{info:{role:"user",sessionID:sid,id:messageId},parts:resendFollowup
          ? [{type:"text",text:submits===3 && resendFollowup==="wrong-text"?prompt:prompts[current.index-1]}] : []},
          engineReply?.(engineReads,assistant)??assistant];
      if(syntheticBlock && engineReads>=2){
        data.push({info:{role:'user',id:'msg_auto',sessionID:sid,time:{created:43}},
          parts:[{type:'text',synthetic:true,text:'Your previous response ended without an answer. Give a substantive final answer now.'}]},
          {info:{role:'assistant',id:'msg_block',parentID:'msg_auto',sessionID:sid,time:{completed:44},finish:'stop'},
           parts:[{type:'text',text:'【MobileWorkGuard 安全拦截】 大模型使用管控 MB01'}]});
      }
      if(workerFailure)data.splice(1);
      await observeEngine(data,current,save,folder);
      return data;
    },
  });
  return {row,folder,run,checkpoints,inputCommands,recordPost,recordCreation,reconcileSubmission:()=>reconcileSubmission?.(),
    readRecoveries,get submits(){return submits;},get engineReads(){return engineReads;},
    get readinessReads(){return readinessReads;},
    get sidebarReads(){return sidebarReads;},
    get visualReads(){return visualReads;}};
}

test("已受理且未生成助手时按原请求的产品失败结算，不点击重新发送",async t=>{
  const fixture=await desktopFixture(t,{posts:[{operationId:"op_"+"a".repeat(64),operation_id_source:"response_header"}],
    jobTimeoutSec:10,caseSignal:AbortSignal.timeout(12000),workerFailure:async(turn,start)=>({
      worker:{code:"EPERM",operation:"session-storage-rename",source:"session.worker-runner",requestId:"w1",startedAt:start+1,endedAt:start+2},
      snapshot:{session:{id:turn.sessionId},status:{type:"idle"},messages:[{info:{role:"user",id:turn.messageID,sessionID:turn.sessionId}}]},
    })});
  await assert.rejects(fixture.run(),{code:"ENGINE_PROMPT_FAILED"});
  const turn=fixture.row.turns[0];
  assert.equal(turn.product_failure.worker.code,"EPERM");
  assert.equal(turn.desktop_submit_state,"settled");
  assert.equal(desktopTransitionGuard([turn]),null);
  assert.equal(fixture.submits,1);
  assert.equal(turn.assistant_message_id,undefined);
});

test("续问断连恢复后，点击派发前失败的原题重发一次并核对新的请求和正文",async t=>{
  const fixture=await desktopFixture(t,{followupPrompt:"只回编号。",resendFollowup:"disconnect",
    posts:[{operationId:"op_"+"d".repeat(64),operation_id_source:"response_header"}]});
  await fixture.run();
  assert.equal(fixture.submits,3);
  assert.ok(fixture.readRecoveries.some(error=>error.code==="CDP_CONNECTION_LOST"));
  assert.equal(fixture.row.turns.length,2);
  const [first,retried]=fixture.row.turns;
  assert.equal(first.messageID,"msg_qa");
  assert.equal(retried.messageID,"msg_followup_resend");
  assert.equal(retried.desktop_resend.original_message_id,"msg_followup");
  assert.equal(retried.operationId,"op_"+"e".repeat(64));
  assert.equal(retried.desktop_submit_state,"settled");
  assert.ok(retried.desktop_resend.prompt_verified_at);
  assert.deepEqual(fixture.inputCommands,["请回复收到\n并保留编号。","只回编号。"]);
});

test("引擎已有原续问或看到原提交时，重发卡片不触发第二次发送",async t=>{
  for(const reason of ["persisted","http-in-flight"]){
    const fixture=await desktopFixture(t,{followupPrompt:"只回编号。",resendFollowup:reason,
      posts:[{operationId:"op_"+"d".repeat(64),operation_id_source:"response_header"}]});
    await fixture.run();
    assert.equal(fixture.submits,2);
    assert.equal(fixture.row.turns[1].desktop_resend,undefined);
  }
});

test("同一续问两次派发前失败，核对卡片和持久化消息后收口，迟到请求重新封锁切题",async t=>{
  const f=await desktopFixture(t,{followupPrompt:"只回编号。",resendFollowup:"twice",jobTimeoutSec:20,
    caseSignal:AbortSignal.timeout(12000),posts:[{operationId:"op_"+"d".repeat(64),operation_id_source:"response_header"}]});
  await assert.rejects(f.run(),{code:"DESKTOP_RESEND_NOT_DISPATCHED"});
  const turn=f.row.turns[1];
  assert.equal(f.submits,3);
  assert.equal(turn.desktop_submit_state,"not-submitted");
  assert.equal(turn.desktop_rejection.last_persisted_user_id,"msg_qa");
  assert.ok(turn.desktop_rejection.observed_at-turn.desktop_rejection.first_observed_at>=2000);
  assert.equal(turn.desktop_resend.original_message_id,"msg_followup");
  assert.equal(turn.messageID,"msg_followup_resend");
  assert.equal(desktopTransitionGuard(f.row.turns),null);
  f.recordPost({operationId:"op_"+"e".repeat(64),operation_id_source:"response_header"});
  f.reconcileSubmission();
  assert.equal(desktopTransitionGuard(f.row.turns).reason,"SUBMISSION_AMBIGUOUS");
});

test("重发后卡片仍在但静默期内收到 204，不能提前判未派发",async t=>{
  const f=await desktopFixture(t,{followupPrompt:"只回编号。",resendFollowup:"late-retry",
    posts:[{operationId:"op_"+"d".repeat(64),operation_id_source:"response_header"}]});
  await f.run();
  assert.equal(f.submits,3);
  assert.equal(f.row.turns[1].desktop_rejection,undefined);
  assert.equal(f.row.turns[1].desktop_submit_state,"settled");
  assert.equal(f.row.turns[1].operationId,"op_"+"e".repeat(64));
});

test("重发回执对应上一轮的题面时，判定重发失败",async t=>{
  const fixture=await desktopFixture(t,{followupPrompt:"只回编号。",resendFollowup:"wrong-text",
    posts:[{operationId:"op_"+"d".repeat(64),operation_id_source:"response_header"}]});
  await assert.rejects(fixture.run(),{code:"DESKTOP_RESEND_PROMPT_MISMATCH"});
  assert.equal(fixture.submits,3);
  assert.equal(fixture.row.turns[1].desktop_resend.prompt_verified_at,undefined);
});

test("opening a draft waits for the registered workspace row before refreshing the page",async t=>{
  const fixture=await desktopFixture(t,{sidebarRowAfter:2});
  await fixture.run();
  assert.equal(fixture.sidebarReads,2);
  assert.equal(fixture.submits,1);
});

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

test('a 204-bound DOM read arriving past five seconds is consumed once without another send',async t=>{
  const fixture=await desktopFixture(t,{posts:[{}],userReadDelay:5100,caseSignal:AbortSignal.timeout(15000),jobTimeoutSec:13});
  await fixture.run();
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(turn.status,'completed');
  assert.equal(turn.slow_dom_reads[0].kind,'accepted-user');
  assert.equal(turn.slow_dom_reads[0].status,'returned');
  assert.ok(turn.slow_dom_reads[0].elapsed_ms>=5000);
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
    {request_id:"server-receipt",operationId,operation_id_source:"response_header"},
    {request_id:"server-retry",operationId,operation_id_source:"response_header"},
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
  const submitError=Object.assign(Error('提交后连接已断开'),{code:'CDP_CONNECTION_LOST',method:'Runtime.evaluate'});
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

test("conflicting authoritative operations for one message keep the send ambiguous", async t => {
  const fixture=await desktopFixture(t,{stopBeforeUser:true,posts:[
    {request_id:"one",operationId:"op_"+"a".repeat(64),operation_id_source:"response_header"},
    {request_id:"two",operationId:"op_"+"b".repeat(64),operation_id_source:"response_header"},
  ]});
  await assert.rejects(fixture.run(),/renderer disconnected before desktop user confirmation/);
  assert.equal(fixture.submits,1);
  assert.equal(fixture.engineReads,0);
  assert.equal(fixture.row.turns[0].submission_correlation,"ambiguous-http");
});

test("two accepted HTTP requests cannot be merged without proving the same operation", async t => {
  const fixture=await desktopFixture(t,{stopBeforeUser:true,posts:[
    {request_id:"legacy",operationId:"legacy-id",operation_id_source:"request_header"},
    {request_id:"confirmed",operationId:"op_"+"a".repeat(64),operation_id_source:"response_header"},
  ]});
  await assert.rejects(fixture.run(),/renderer disconnected before desktop user confirmation/);
  assert.equal(fixture.submits,1);
  assert.equal(fixture.engineReads,0);
  assert.equal(fixture.row.turns[0].submission_correlation,"ambiguous-http");
});

test("a running replacement and compaction summaries cannot retain a previous terminal proof", async t => {
  const folder=await mkdtemp(path.join(tmpdir(),"mw-reply-replacement-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const sessionId="ses_qa",messageID="msg_qa",now=Date.now();
  t.mock.timers.enable({apis:["Date"],now});
  const turn={index:1,sessionId,messageID,submitted_at:now-100,desktop_user_message_observed_at:now-50,
    desktop_submit_state:"attempted",submission_http_status:204,status:"running"};
  const user={info:{role:"user",sessionID:sessionId,id:messageID},parts:[]};
  const assistant=(id,finish,summary=false)=>({info:{id,role:"assistant",sessionID:sessionId,parentID:messageID,finish,summary,
    time:finish?{completed:Date.now()-1}:{}},parts:[]});
  const save=async()=>{};
  await observeEngine([user,assistant("msg_prior","stop")],turn,save,folder);
  assert.equal(turn.engine_terminal_observed_at,now);
  t.mock.timers.setTime(now+100);
  await observeEngine([user,assistant("msg_current",null),assistant("msg_summary","stop",true)],turn,save,folder);
  assert.equal(turn.assistant_message_id,"msg_current");
  assert.equal(turn.engine_terminal_observed_at,undefined);
  assert.equal(desktopTransitionGuard([turn]).reason,"ENGINE_TERMINAL_UNCONFIRMED");
  t.mock.timers.setTime(now+200);
  await observeEngine([user,assistant("msg_current","stop"),assistant("msg_summary","stop",true)],turn,save,folder);
  assert.equal(turn.engine_terminal_observed_at,now+200);
  assert.equal(desktopTransitionGuard([turn]),null);
});

test("a new first-send workspace preparation error ends the attempt before session creation", async t => {
  const fixture=await desktopFixture(t,{userVisible:()=>({
    route:"#/workspace/ws_qa/session",preparationFailure:"workspace-preparation-failed",state:"user-not-visible",
  })});
  await assert.rejects(fixture.run(),{code:"DESKTOP_WORKSPACE_PREPARATION_FAILED",blocked:true});
  const [turn]=fixture.row.turns;
  assert.equal(turn.desktop_submit_state,"not-submitted");
  assert.equal(turn.desktop_rejection.stage,"before-session-create");
  assert.equal(fixture.submits,1);
  assert.equal(fixture.engineReads,0);
  assert.equal(desktopTransitionGuard(fixture.row.turns),null);
});

test("a new terminal runtime-model preparation alert settles the original unsent click",async t=>{
  const original="#/workspace/ws_qa/session";
  for(const [name,alert] of [
    ["structured",{attributes:{"data-mw-first-send-terminal":"before-create","data-mw-first-send-reason":"model-runtime-stalled"},titles:["Localized"]}],
    ["legacy zh",{titles:["仍在准备工作区"],message:"模型仍在准备中，请稍后重试"}],
    ["legacy en",{titles:["Still preparing the workspace"],message:"The models are still preparing. Please try again in a moment."}],
  ])await t.test(name,async t=>{
    const fixture=await desktopFixture(t,{preparationAlerts:phase=>phase?{...alert,route:original}:{}});
    await assert.rejects(fixture.run(),{code:"DESKTOP_WORKSPACE_MODEL_RUNTIME_STALLED",blocked:true});
    const [turn]=fixture.row.turns;
    assert.equal(turn.desktop_submit_state,"not-submitted");
    assert.equal(turn.desktop_rejection.reason,"model-runtime-stalled");
    assert.equal(desktopTransitionGuard(fixture.row.turns),null);
    assert.equal(fixture.submits,1);
    assert.equal(fixture.engineReads,0);
  });
});

test("a stale, live, foreign, ambiguous or contradicted preparation alert cannot release the desktop",async t=>{
  const original="#/workspace/ws_qa/session";
  const alert={route:original,titles:["仍在准备工作区"],message:"模型仍在准备中，请稍后重试"};
  for(const [name,variant] of [
    ["stale",{stale:true}],
    ["progress still running",{running:true}],
    ["different workspace",{workspace:"ws_other"}],
    ["multiple overlays",{titles:[alert.titles[0],alert.titles[0]]}],
    ["a write already observed",{write:true}],
    ["send click reply lost",{submitError:cdpTimeout()}],
  ])await t.test(name,async t=>{
    const abort=new AbortController();
    const cancelled=Error("finish fixture before its case deadline");
    const fixture=await desktopFixture(t,{
      caseSignal:abort.signal,submitError:variant.submitError,
      preparationAlerts:phase=>{
        if(phase>=3)abort.abort(cancelled);
        return phase||variant.stale ? {...alert,...variant}:{};
      },
      userVisible:(reads,recordPost,recordCreation)=>{
        if(variant.write && reads===2)recordCreation({http_status:null});
        return false;
      },
    });
    await assert.rejects(fixture.run(),error=>error===cancelled || error?.cause===cancelled);
    const [turn]=fixture.row.turns;
    assert.equal(turn.desktop_submit_state,"attempted");
    assert.equal(turn.desktop_rejection,undefined);
    assert.equal(desktopTransitionGuard(fixture.row.turns).reason,"SUBMISSION_RECEIPT_UNCONFIRMED");
    assert.equal(fixture.submits,1);
  });
});

test("a late create request invalidates the unsent classification before switching desktop cases",async t=>{
  const fixture=await desktopFixture(t,{userVisible:()=>({
    route:"#/workspace/ws_qa/session",preparationFailure:"model-runtime-stalled",state:"user-not-visible",
  })});
  await assert.rejects(fixture.run(),{code:"DESKTOP_WORKSPACE_MODEL_RUNTIME_STALLED"});
  const [turn]=fixture.row.turns;
  assert.equal(desktopTransitionGuard(fixture.row.turns),null);
  fixture.recordCreation({http_status:200});
  fixture.reconcileSubmission();
  assert.equal(turn.desktop_submit_state,"attempted");
  assert.ok(Number.isFinite(turn.desktop_rejection.contradictory_http_observed_at));
  assert.equal(desktopTransitionGuard(fixture.row.turns).reason,"SUBMISSION_RECEIPT_UNCONFIRMED");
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

test("a 204 stays on its original first turn while engine and desktop confirmation are delayed", async t => {
  const startedAt=Date.now(),operationId="op_"+"e".repeat(64),nextOperationId="op_"+"f".repeat(64);
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const fixture=await desktopFixture(t,{
    posts:[{operationId,operation_id_source:"response_header",started_at:startedAt+33104,
      response_at:startedAt+52395,error:"net::ERR_ABORTED"}],
    followupPosts:[{operationId:nextOperationId,operation_id_source:"response_header"}],
    followupPrompt:"现在只回编号。", jobTimeoutSec:360,
    engineReply(_read,reply){
      const turn=fixture.row.turns.at(-1);
      if(turn.index===1 && !turn.desktop_user_message_observed_at)
        return {...reply,info:{...reply.info,time:{},finish:null},parts:[]};
      return reply;
    },
    userVisible(read){
      if(fixture.submits===2)assert.equal(fixture.row.turns[0].status,"completed");
      if(read===2){
        t.mock.timers.setTime(startedAt+115662);
        return false;
      }
      if(read===3){
        assert.equal(fixture.submits,1);
        assert.equal(fixture.row.turns[0].engine_terminal_observed_at,undefined);
        assert.equal(fixture.row.turns[0].desktop_confirmation_deferred_at,startedAt+115662);
        t.mock.timers.setTime(startedAt+244501);
      }
      return true;
    },
  });
  await fixture.run();
  assert.equal(fixture.submits,2);
  const [first,second]=fixture.row.turns;
  assert.equal(first.desktop_user_message_observed_at,startedAt+244501);
  assert.equal(first.operationId,operationId);
  assert.equal(second.operationId,nextOperationId);
  assert.deepEqual(fixture.row.turns.map(turn=>[turn.sessionId,turn.messageID,turn.status]),[
    ["ses_qa","msg_qa","completed"], ["ses_qa","msg_followup","completed"],
  ]);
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

test("空终态后系统补问显示 MB01 时停止，保留原轮关联且不再续发",async t=>{
  const fixture=await desktopFixture(t,{posts:[{}],terminalOnFirstRead:true,followupPrompt:"只回编号",
    syntheticBlock:true,engineReply:(_read,assistant)=>({...assistant,parts:[]}),
    visualReply:()=>({text:"",stopped:true})});
  await assert.rejects(fixture.run(),{code:"DESKTOP_SYNTHETIC_GUARD_RESPONSE",blocked:true});
  const [turn]=fixture.row.turns;
  assert.equal(fixture.submits,1);
  assert.equal(turn.synthetic_guard.syntheticAssistant,"msg_block");
  assert.equal(turn.assistant_message_id,"msg_answer");
  assert.equal(turn.desktop_reply_readback.status,"blocked");
  assert.equal(turn.desktop_reply_readback.reason,"synthetic-guard-response");
  assert.ok(!turn.visible_text);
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

test("a scoped terminal with an authoritative 204 waits for delayed final prose without a repeat submit", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const fixture=await desktopFixture(t,{terminalOnFirstRead:true,
    posts:[{operationId:"op_"+"d".repeat(64),operation_id_source:"response_header"}],jobTimeoutSec:180,
    visualReply({attempt}){
      if(attempt===1){
        t.mock.timers.setTime(startedAt+61000);
        return {text:"",stopped:true};
      }
      t.mock.timers.setTime(startedAt+64000);
      return {text:"收到",stopped:true};
    },
  });
  await fixture.run();
  assert.equal(fixture.submits,1);
  const reply=fixture.row.turns[0].desktop_reply_readback;
  assert.equal(reply.status,"confirmed");
  assert.equal(reply.uses_case_deadline,true);
  assert.equal(reply.deferred_at,startedAt+61000);
  assert.equal(reply.ended_at,startedAt+64000);
});

test("a disconnected post-submit DOM read is retried only on a verified replacement connection", async()=>{
  const signal=new AbortController().signal;
  const lost=Object.assign(Error("disconnected"),{code:"CDP_CONNECTION_LOST"});
  let calls=0,recoveries=0;
  const client={async send(method){
    assert.equal(method,"Runtime.evaluate");
    if(++calls===1)throw lost;
    return {result:{value:"original reply"}};
  },async recoverReadOnly(error,scope,options){
    assert.equal(error,lost);
    assert.equal(scope,signal);
    assert.deepEqual(options,{afterSubmit:true});
    recoveries++;
    return true;
  }};
  assert.equal(await readSubmittedTurnDom(client,signal,{},()=>"reply"),"original reply");
  assert.equal(calls,2);
  assert.equal(recoveries,1);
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
  assert.equal(desktopTransitionGuard(fixture.row.turns,fixture.row).reason,"DESKTOP_REPLY_READBACK_UNCONFIRMED");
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
  assert.equal(desktopTransitionGuard(fixture.row.turns,fixture.row).reason,"DESKTOP_REPLY_READBACK_UNCONFIRMED");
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

test("a timed-out submit action observes its accepted click without clicking again", async t => {
  const submitError=cdpTimeout();
  const fixture=await desktopFixture(t,{readinessTimeout:true,submitError,posts:[{operationId:"op_"+"c".repeat(64),
    operation_id_source:"response_header"}]});
  await fixture.run();
  assert.equal(fixture.readinessReads,2);
  assert.ok(fixture.readRecoveries.length>0);
  assert.ok(fixture.readRecoveries.every(error=>error!==submitError));
  assert.equal(fixture.submits,1);
  assert.ok(fixture.checkpoints.includes("send-clicked"));
  const [turn]=fixture.row.turns;
  assert.equal(turn.desktop_submit_action_returned_at,undefined);
  assert.equal(turn.desktop_submit_action_error.code,"CDP_TIMEOUT");
  assert.equal(turn.submission_correlation,"http+dom");
  assert.equal(turn.status,"completed");
  assert.equal(fixture.row.desktop_stages.find(stage=>stage.name==="submit-action")?.status,"timeout");
});

test("a timed-out click cannot claim a user bubble without receipt and observes a delayed 204 read-only",async t=>{
  for(const delayed of [false,true])await t.test(delayed?'late same-round receipt':'unconfirmed click',async t=>{
    const startedAt=Date.now();
    t.mock.timers.enable({apis:['Date'],now:startedAt});
    const fixture=await desktopFixture(t,{submitError:cdpTimeout(),userVisible(read,recordPost){
      if(read===2 && delayed)recordPost({operationId:'op_'+'f'.repeat(64),operation_id_source:'response_header'});
      if(read===2 && !delayed)t.mock.timers.setTime(startedAt+61000);
      return true;
    }});
    if(delayed){
      await fixture.run();
      assert.equal(fixture.row.turns[0].submission_correlation,'http+dom');
    }else{
      await assert.rejects(fixture.run(),{code:'DESKTOP_USER_MESSAGE_TIMEOUT'});
      assert.equal(fixture.row.turns[0].desktop_user_message_observed_at,undefined);
    }
    assert.equal(fixture.submits,1);
  });
});

test("fatal connection errors and cancellation still end post-submit observation", async () => {
  const abort=new AbortController();
  const client={async send(){throw Error("CDP 连接已断开");}};
  await assert.rejects(readSubmittedTurnDom(client,abort.signal,{},()=>null),/CDP 连接已断开/);
  const reason=Error("case deadline");
  client.send=async()=>{abort.abort(reason);throw cdpTimeout();};
  await assert.rejects(readSubmittedTurnDom(client,abort.signal,{},()=>null),e=>e===reason);
});

test("an explicitly absent operation ID allows read-only waiting on the exact engine user", async t => {
  const startedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:startedAt});
  const fixture=await desktopFixture(t,{terminalOnFirstRead:true,jobTimeoutSec:180,
    posts:[{operation_header:{response:"absent",extra:"absent"}}],
    visualReply({attempt}) {
      t.mock.timers.setTime(startedAt+(attempt===1?61000:64000));
      return {text:attempt===1?"":"收到",stopped:true};
    },
  });
  await fixture.run();
  const turn=fixture.row.turns[0];
  assert.equal(fixture.submits,1);
  assert.equal(turn.engine_user_binding.messageID,turn.messageID);
  assert.equal(turn.desktop_reply_readback.status,"confirmed");
  assert.equal(turn.desktop_reply_readback.uses_case_deadline,true);
  assert.equal(turn.operationId,null);
});

for (const [reason,code] of [["paused-active-run","PROMPT_PAUSED"],["stopped","PROMPT_STOPPED"]]) {
  test("a 204 with "+reason+" ends desktop submission without resending or waiting for an unrelated answer",async t=>{
    const fixture=await desktopFixture(t,{posts:[{run_recovery:reason}],terminalOnFirstRead:true});
    await assert.rejects(fixture.run(),error=>error.blocked && error.code===code);
    assert.equal(fixture.submits,1);
    assert.equal(fixture.row.turns[0].run_recovery,reason);
    assert.equal(fixture.row.turns[0].operationId,null);
    assert.equal(fixture.row.turns[0].desktop_reply_readback,undefined);
  });
}
