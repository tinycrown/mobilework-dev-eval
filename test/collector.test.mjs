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
  c.onEvent("Runtime.exceptionThrown", { exceptionDetails: { exception: { description: "TypeError: secret token private" } } });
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
