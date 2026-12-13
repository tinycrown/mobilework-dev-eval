import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createCollector } from "../src/collector.mjs";

function temporary(t) {
  const root = path.resolve(tmpdir());
  const dir = mkdtempSync(path.join(root, "mw-dev-collector-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), root);
    assert(path.basename(dir).startsWith("mw-dev-collector-"));
    rmSync(dir, { force: true, recursive: true });
  });
  return dir;
}
const readRows = (dir, name) => readFileSync(path.join(dir, name), "utf8").trim().split("\n").map(JSON.parse);
function start(c, id, workspace, session, op) {
  c.onEvent("Network.requestWillBeSent", { requestId: id, timestamp: 20,
    request: { url: "http://127.0.0.1:49321/workspace/" + workspace + "/mobilecoder/session/" + session + "/message?token=PRIVATE",
      method: "POST", headers: { authorization: "Bearer PRIVATE", cookie: "PRIVATE", "x-mw-operation-id": op },
      postData: '{"prompt":"PRIVATE"}' } });
}
test("sandbox approval routes keep the API name but redact IDs in events and slow routes", async t => {
  const dir = temporary(t), c = createCollector(dir);
  c.setCase("OPS-C03", { workspaceId: "ws_test" });
  const base = "/workspace/:id/mobilecoder/sandbox/session/:id/";
  const names = ["approval", "approvals"];
  for (const name of names) {
    const url = "http://127.0.0.1:49321/workspace/ws_test/mobilecoder/sandbox/session/ses_test/" +
      name + "/e55df5a1d382b673cb4147e925dea347?directory=PRIVATE";
    c.onEvent("Network.requestWillBeSent", { requestId: name, timestamp: 1, request: { url, method: "POST", headers: {} } });
    c.onEvent("Network.responseReceived", { requestId: name, timestamp: 2, response: { status: 200, headers: {} } });
    c.onEvent("Network.loadingFinished", { requestId: name, timestamp: 2, encodedDataLength: 10 });
  }
  const { networkHealth } = await c.close();
  const routes = names.map(name => base + name + "/:id");
  assert.deepEqual(readRows(dir, "events.ndjson").filter(e => e.kind === "request").map(e => e.route), routes);
  assert.deepEqual(networkHealth.slowestRoutes.map(r => r.route).sort(), routes.map(route => "POST " + route).sort());
});

test("reports window-wide deliverable polling separately without attributing unrelated workspaces to the test", async t=>{
  const dir=temporary(t),c=createCollector(dir);
  c.setCase("SES-02",{workspaceId:"test-a"});
  for(const [i,[ws,method]] of [["test-a","GET"],["other-ws","OPTIONS"],["other-ws","GET"],["test-a","GET"]].entries()){
    c.onEvent("Network.requestWillBeSent",{requestId:String(i),request:{
      url:"http://127.0.0.1:49321/workspace/"+ws+"/deliverables-summary",method}});
  }
  const summary=await c.close();
  assert.deepEqual(summary.networkHealth.deliverablesSummary,{workspaceCount:2,get:3,options:1});
  const rows=readRows(dir,"events.ndjson");
  assert.equal(rows.filter(x=>x.route==="/workspace/:id/deliverables-summary").length,2);
  assert.equal(JSON.stringify(rows).includes("other-ws"),false);
});

test("retains request ownership across case changes, pairs early events, and strips request payload", async t => {
  const dir = temporary(t), c = createCollector(dir);
  c.setCase("SES-02");
  start(c, "201.1", "test-a", "ses_a", "op-a");
  start(c, "201.2", "personal", "ses_private_personal", "op-private-personal");
  c.noteRow("SES-02", { workspaceId: "test-a", turns: [{ index: 1, sessionId: "ses_a", messageID: "msg_1", status: "running" }] });
  c.setCase("INT-02", { workspaceId: "test-b" });
  c.onEvent("Network.responseReceived", { requestId: "201.1", timestamp: 20.5, response: { status: 503, headers: { "Set-Cookie": "PRIVATE" } } });
  c.onEvent("Network.loadingFinished", { requestId: "201.1", timestamp: 20.75, encodedDataLength: 120 });
  c.onEvent("Network.loadingFailed", { requestId: "201.2", errorText: "PRIVATE" });
  c.onEvent("Network.eventSourceMessageReceived", { requestId: "sse", data: '{"type":"message.part.updated","properties":{"sessionID":"ses_a","payload":"PRIVATE"}}' });
  const summary = await c.close();
  const rows = readRows(dir,"events.ndjson");
  const ended = rows.find(x => x.kind === "request-finished");
  assert.equal(ended.caseId, "SES-02"); assert.equal(ended.elapsedMs, 750); assert.equal(ended.ids.operationId, "op-a");
  assert.equal(rows.find(x => x.kind === "stream").event, "message.part.updated");
  assert.equal(JSON.stringify(rows).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(rows).includes("ses_private_personal"), false); assert(summary.unmatched > 0);
});
test("reports console diagnostics before login and real turn, tool and performance fields at checkpoints", async t => {
  const dir = temporary(t), c = createCollector(dir);
  c.onEvent("DevEval.rendererHealth",{ state:"complete", login:true, editor:false,workspace:false });
  c.onEvent("Runtime.consoleAPICalled", { type: "error", args: [{ value: "Private chat text MW101050020" }],
    stackTrace: { callFrames: [{ url: "http://localhost/foo/renderer.js?key=PRIVATE", lineNumber: 18, columnNumber: 4 }] } });
  c.onEvent("Runtime.exceptionThrown", { exceptionDetails: { exception: { description: "TypeError: EPERM secret token private" } } });
  c.setCase("FIL-21"); const row = { turns: [{ index: 1, sessionId: "ses_one", messageID: "msg_two",
    status:"completed", operationId: "op-real", started_at: 200, submitted_at: 230, first_visible_observed_at: 300, ended_at: 430,
    steps: [{ id: "msg_three", model: "fixture", tokens: { input: 10, output: 5 } }],
    tools: [{ callId:"call_1",name:"read",status:"completed",time:{start:350,end:368} }] }] };
  c.noteRow("FIL-21",row); c.noteRow("FIL-21",row); await c.close();
  const rows = readRows(dir,"events.ndjson");
  const consoleError = rows.find(x=>x.kind === "renderer-console");
  assert.equal(rows.find(x=>x.kind === "renderer-health").login,true);
  assert.deepEqual(consoleError.codes,["MW101050020"]); assert.equal(consoleError.stack[0].script, "renderer.js");
  assert.equal(rows.find(x=>x.kind==="renderer-exception").name,"TypeError");
  assert.deepEqual(rows.find(x=>x.kind==="renderer-exception").codes,["EPERM"]);
  const turns = rows.filter(x=>x.kind === "turn-snapshot"); assert.equal(turns.length, 1);
  assert.equal(turns[0].firstVisibleMs,70); assert.equal(turns[0].durationMs,230); assert.equal(turns[0].steps[0].tokens.output,5);
  assert.equal(rows.find(x=>x.kind==="tool-snapshot").durationMs,18);
  assert.doesNotMatch(JSON.stringify(rows), /Private chat|secret token|PRIVATE/);
});
test("reads only appended backend records with an exact observed ID, reports malformed and partial lines", async t => {
  const dir = temporary(t), file = path.join(dir,"source.ndjson");
  writeFileSync(file, '{"operationId":"op-one","event":"previous"}\n{"payload":"half');
  const c = createCollector(dir, {logFiles:[file]});
  c.setCase("INT-03"); c.noteRow("INT-03", {workspaceId:"ws_a",turns:[{operationId:"op-one", sessionId:"ses_test"}]});
  appendFileSync(file, '"}\n');
  for (const r of [
    {attrs:{"session.id":"ses_test"},traceId:"trace-current",event:"memory.write",duration_ms:14,secret:"PRIVATE"},
    {traceId:"trace-current",spanId:"span-child",event:"model.started",tokens:22},
    {workspaceId:"ws_a",event:"unowned"},
    {sessionId:"ses_test_other",event:"other"},
    {operationId:"op-one",event:"permission.replied",status:"ok"}
  ]) appendFileSync(file,JSON.stringify(r)+"\n");
  appendFileSync(file,'not JSON\n{"operationId":"op-one"');
  const stats = await c.close();
  assert.equal(stats.backend[0].matched, 3, JSON.stringify(stats.backend));
  const rows = readRows(dir,"backend.ndjson");
  assert.deepEqual(rows.map(x=>x.event),["memory.write","model.started","permission.replied"]);
  assert.equal(rows[0].durationMs,14); assert.equal(stats.backend[0].invalid,1);
  assert.equal(stats.backend[0].partial,true); assert.doesNotMatch(JSON.stringify(rows),/PRIVATE|unowned|previous/);
});

test("decodes the public dev engine and model trace registries and joins spans by their real IDs", async t => {
  const dir = temporary(t);
  const engine = path.join(dir,"engine-trace-registry.ndjson"), model = path.join(dir,"model-trace-registry.ndjson");
  const extra = path.join(dir,"export.ndjson");
  for (const f of [engine,model,extra]) writeFileSync(f,"");
  const c = createCollector(dir,{logFiles:[extra,engine,model]});
  c.setCase("SES-02"); c.noteRow("SES-02",{turns:[{sessionId:"ses_test",messageID:"msg_root"}]});
  const trace = "a".repeat(32), span = "b".repeat(16);
  appendFileSync(engine,JSON.stringify({s:"ses_test",r:"msg_root",tp:"00-"+trace+"-"+span+"-01",at:42})+"\n");
  appendFileSync(model,JSON.stringify({sessionId:"ses_test",msgId:"msg_llm",modelCallId:"modelCall_1",providerId:"demo",at:48})+"\n");
  appendFileSync(extra,JSON.stringify({traceId:trace,event:"child.started"})+"\n");
  await c.close(); const rows=readRows(dir,"backend.ndjson");
  assert.equal(rows.length,3);
  assert.deepEqual(rows[0].ids,{ sessionId:"ses_test",messageId:"msg_root",traceId:trace,spanId:span });
  assert.equal(rows[1].event,"model.trace"); assert.equal(rows[1].ids.messageId,"msg_llm");
  assert.equal(rows[1].ids.modelCallId,"modelCall_1"); assert.equal(rows[2].caseId,"SES-02");
});

test("exports per-case deduplicated observed IDs with per-source counts; never derives an operation ID from CDP", async t => {
  const dir = temporary(t), a = path.join(dir,"cases","SES-02");
  mkdirSync(a,{recursive:true}); mkdirSync(path.join(dir,"untrusted"));
  const backend = path.join(dir,"model-trace-registry.ndjson"); writeFileSync(backend,"");
  const c=createCollector(dir,{logFiles:[backend]});
  c.setCase("SES-02",{workspaceId:"test-a"});
  start(c,"11.2","test-a","ses_a",undefined);
  c.noteRow("SES-02",{turns:[{sessionId:"ses_a",messageID:"msg_root",assistant_message_id:"msg_answer",
    steps:[{id:"msg_answer"}],tools:[{callId:"call_13",name:"read"}]}]});
  c.onEvent("Network.responseReceived",{requestId:"11.2",timestamp:21,response:{status:200,headers:{"X-Request-ID":"server123"}}});
  appendFileSync(backend,JSON.stringify({sessionId:"ses_a",msgId:"msg_answer",modelCallId:"model_b",traceId:"trace_b",spanId:"span_c"})+"\n");
  c.setCase("../untrusted"); c.setCase("NOT-CREATED"); const stats=await c.close();
  assert.deepEqual(stats.traceIndexes,["SES-02"]); assert.equal(existsSync(path.join(dir,"untrusted","trace-index.json")),false);
  const index=JSON.parse(readFileSync(path.join(a,"trace-index.json"),"utf8"));
  assert.deepEqual(index.ids.messageId,["msg_root","msg_answer"]); assert.deepEqual(index.ids.cdpRequestId,["11.2"]);
  assert.deepEqual(index.ids.httpRequestId,["server123"]); assert.deepEqual(index.ids.callId,["call_13"]);
  assert.deepEqual(index.ids.modelCallId,["model_b"]); assert.deepEqual(index.ids.spanId,["span_c"]);
  assert(index.missingIds.includes("operationId")); assert.equal(index.backendRecords,1);
  assert.deepEqual(index.bySource.backend.ids.traceId,["trace_b"]); assert.equal(index.bySource["cdp-stream"].records,0);
  assert.equal(index.backendSources[0].recordsForCase,1);
  assert(existsSync(path.resolve(a,index.files.events))); assert(existsSync(path.resolve(a,index.files.backend)));
});

test("does not write through a linked case directory", async t => {
  const dir=temporary(t), real=path.join(dir,"private"); mkdirSync(real); mkdirSync(path.join(dir,"cases"));
  try {
    symlinkSync(real,path.join(dir,"cases","SES-02"),process.platform==="win32"?"junction":"dir");
  } catch(e) { if(e.code==="EPERM"){t.skip("link creation unavailable");return;}throw e; }
  const c=createCollector(dir); c.setCase("SES-02"); const stats=await c.close();
  assert.deepEqual(stats.traceIndexes,[]); assert.equal(existsSync(path.join(real,"trace-index.json")),false);
});

test("counts each owned HTTP failure once, separates cancellation after 204 and retains all network events", async t => {
  const dir = temporary(t), collector = createCollector(dir);
  collector.setCase("OPS-C03", {workspaceId:"test-a"});
  function response(requestId, status) {
    collector.onEvent("Network.responseReceived", {requestId, response:{status, headers:{}}});
  }
  for (const id of ["409", "503", "accepted", "canceled", "network"]) {
    start(collector,id,"test-a","ses_a");
  }
  response("409",409);
  collector.onEvent("Network.loadingFinished",{requestId:"409"});
  response("503",503);
  collector.onEvent("Network.loadingFailed",{requestId:"503",errorText:"net::ERR_CONNECTION_RESET"});
  response("accepted",204);
  collector.onEvent("Network.loadingFailed",{requestId:"accepted",errorText:"net::ERR_ABORTED"});
  collector.onEvent("Network.loadingFailed",{requestId:"canceled",canceled:true});
  collector.onEvent("Network.loadingFailed",{requestId:"network",errorText:"net::ERR_NETWORK_CHANGED"});
  start(collector,"unattributed","other","ses_other");
  response("unattributed",500);
  const stats = await collector.close();
  assert.deepEqual(stats.requestOutcomes,{httpFailures:2,networkFailures:1,canceled:2,canceledAfter204:1});
  assert.equal(stats.observedErrors,3);
  const events = readRows(dir,"events.ndjson");
  assert.deepEqual(events.filter(row=>row.cdpRequestId==="accepted").map(row=>row.kind),
    ["request","response","request-failed"]);
  assert.equal(events.filter(row=>row.httpStatus===409).length,2);
});

test("retains recovery action and exact turn IDs for late attribution without recording the query or payload", async t => {
  const dir = temporary(t), collector = createCollector(dir);
  collector.setCase("OPS-C03");
  collector.onEvent("Network.requestWillBeSent", {requestId:"101.1",request:{
    method:"POST",url:"http://127.0.0.1:49321/workspace/test-a/run-recovery/ses_a/msg_root/retry-now?key=PRIVATE",
    postData:"PRIVATE",
  }});
  collector.onEvent("Network.responseReceived",{requestId:"101.1",response:{status:404,headers:{}}});
  collector.onEvent("Network.loadingFinished",{requestId:"101.1"});
  collector.noteRow("OPS-C03",{turns:[{sessionId:"ses_a",messageID:"msg_root"}]});
  const stats = await collector.close();
  const rows = readRows(dir,"events.ndjson").filter(row=>row.cdpRequestId==="101.1");
  assert.equal(rows.length,3);
  assert.equal(rows[0].route,"/workspace/:id/run-recovery/:id/:id/retry-now");
  assert.deepEqual(rows[0].ids,{workspaceId:"test-a",sessionId:"ses_a",messageId:"msg_root"});
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE/);
  assert.equal(stats.observedErrors,1);
});

test("attaches failed turn traces only as diagnostics with matching receipts, registry identity and time bounds", async t => {
  const dir = temporary(t), engine = path.join(dir,"engine-trace-registry.ndjson");
  const model = path.join(dir,"model-trace-registry.ndjson");
  const collector = createCollector(dir,{logFiles:[engine,model],productTraceFiles:[engine,model]});
  const job = {case_id:"OPS-C03",run_id:"run_1"};
  const workspaceId="test-a", sessionId="ses_a", traceId="a".repeat(32), spanId="b".repeat(16);
  const turns = ["timeout","failed","blocked","failed","failed","timeout","running"].map((status,i)=>({
    status,sessionId,messageID:"msg_"+i,operationId:"op_"+String(i).repeat(64),submit_request_id:"req_"+i,
    submitted_at:100,ended_at:300,engine_user_message_observed_at:140,
  }));
  const row = {...job,workspaceId,started_at:90,ended_at:310,status:"failed",turns,
    workspace_network:turns.map(turn=>({
      workspaceId,sessionId,messageID:turn.messageID,method:"POST",path:"/workspace/test-a/mobilecoder/session/ses_a/prompt_async",
      request_id:turn.submit_request_id,operationId:turn.operationId,operation_id_source:"response_header",
      http_status:204,started_at:110,response_at:125,
    }))};
  row.workspace_network[2].operationId=turns[1].operationId;
  turns[4].submission_correlation="ambiguous-http";
  collector.setCase(job.case_id);
  collector.noteRow(job.case_id,row);
  for (const [i,turn] of turns.entries()) {
    const record={s:sessionId,r:turn.messageID,tp:"00-"+traceId+"-"+spanId+"-01",at:i===3?305:155};
    appendFileSync(engine,JSON.stringify(record)+"\n");
    if (i===5) appendFileSync(engine,JSON.stringify({...record,tp:"00-"+"d".repeat(32)+"-"+spanId+"-01"})+"\n");
  }
  appendFileSync(model,JSON.stringify({sessionId,msgId:"msg_1",traceId,spanId:"c".repeat(16),modelCallId:"call_1",at:175})+"\n");
  await collector.close();
  assert.equal(collector.reconcileDesktopTraces(job,row),2);
  assert.equal(collector.reconcileDesktopTraces(job,row),0);
  assert.equal(turns[0].diagnostic_trace.scope,"engine-only");
  assert.equal(turns[1].diagnostic_trace.scope,"engine-and-model");
  assert.equal(turns[1].diagnostic_trace.traceId,traceId);
  assert.equal(turns[1].diagnostic_trace.records.length,2);
  assert.deepEqual(turns[1].diagnostic_trace.exactModelSpans,[]);
  assert.ok(turns.slice(2).every(turn=>!turn.diagnostic_trace));
  assert.ok(turns.every(turn=>!turn.traceId && !turn.trace_evidence));
  assert.equal(row.status,"failed");
});
