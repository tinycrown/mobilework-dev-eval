import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createCollector } from "../src/collector.mjs";
import { createNetworkTimeline } from "../src/network-timeline.mjs";

const endpoint = "http://127.0.0.1:45122";
const summary = endpoint + "/workspace/ws_previous/deliverables-summary";
const approval = endpoint + "/workspace/ws_current/mobilecoder/permission/per_first/reply";

test('only compact message conflicts get a bounded read and only safe codes persist',async t=>{
  const {dir,read}=fixture(t);
  const ids=[];
  const tl=createNetworkTimeline({dir,readMessageConflict:async(id,origin)=>{
    ids.push([id,origin]);
    if(id==='2')throw Error('PRIVATE');
    return id==='1'?{code:'MW100013001',causeCode:'registry_stale',message:'PRIVATE'}:{causeCode:'PRIVATE',code:'PRIVATE'};
  }});
  const url=endpoint+'/workspace/ws_current/sessions/ses_1/messages';
  for(const [requestId,route,status] of [['0',url,200],['x',summary,409],['1',url,409],['2',url,409],['3',url,409],['4',url,409]]){
    start(tl.observe,requestId,'GET',route);
    tl.observe('Network.responseReceived',{requestId,timestamp:12.2,response:{status,mimeType:'application/json'}});
    tl.observe('Network.loadingFinished',{requestId,timestamp:12.3,encodedDataLength:123});
    await new Promise(resolve=>setImmediate(resolve));
  }
  const stats=await tl.close();
  assert.equal(stats.observerErrors,0);
  assert.deepEqual(ids,[['1',endpoint],['2',endpoint],['3',endpoint]]);
  const events=read();
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE/);
  assert.deepEqual(events.filter(e=>e.kind==='conflict').map(e=>[e.code,e.causeCode]),[['MW100013001','registry_stale']]);
});

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "mw-timeline-"));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(tmpdir()));
    assert(path.basename(dir).startsWith("mw-timeline-"));
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, read: (name = "network-timeline.ndjson") =>
    readFileSync(path.join(dir, name), "utf8").trim().split("\n").map(JSON.parse) };
}

function start(observe, requestId, method, url, data = {}) {
  observe("Network.requestWillBeSent", {
    requestId, timestamp: 12.125, wallTime: 1_780_000_000.125, type: "Fetch",
    request: { method, url, headers: { Authorization: "PRIVATE" }, postData: "PRIVATE", initialPriority: "High" },
    ...data,
  });
}

test("timeline includes prior workspace and preflight without adding pending case events", async t => {
  const { dir, read } = fixture(t);
  const collector = createCollector(dir);
  collector.noteExistingWorkspaces({ existingIds: ["ws_previous"], total: 1, qaCount: 1 });
  collector.setCase("OPS-C03", { workspaceId: "ws_current" });
  const observe = collector.onEvent;
  start(observe, "10.1", "GET", summary);
  start(observe, "11.1", "OPTIONS", summary, {
    type: "Preflight", initiator: { type: "preflight", requestId: "10.1", stack: { url: "PRIVATE" } },
  });
  observe("Network.responseReceived", { requestId: "11.1", timestamp: 12.375,
    response: { status: 204, protocol: "http/1.1", connectionId: 87, connectionReused: true,
      timing: { requestTime: 12.135, sendStart: 135.9, sendEnd: 136, receiveHeadersStart: 239.8,
        receiveHeadersEnd: 240, dnsStart: -1, arbitrary: "PRIVATE" }, headers: { Cookie: "PRIVATE" } } });
  observe("Network.loadingFinished", { requestId: "11.1", timestamp: 12.5, encodedDataLength: 22 });
  start(observe, "12.1", "POST", approval);
  observe("Network.loadingFailed", { requestId: "12.1", timestamp: 15.25,
    canceled: true, errorText: "net::ERR_ABORTED PRIVATE" });
  const stats = await collector.close();
  assert.equal(stats.unmatched, 0);
  assert.equal(stats.openRequestsAtClose, 0);
  assert.equal(stats.networkHealth.backgroundTraffic.requests, 1);
  assert.equal(stats.networkHealth.optionsRequests, 1);
  assert.equal(stats.networkHealth.totalRequests, stats.networkTimeline.requests);
  assert.equal(stats.networkTimeline.openAtClose, 1);
  assert.equal(stats.networkTimeline.writeErrors, 0);
  const owned = read("events.ndjson").filter(e => e.kind === "request");
  assert.deepEqual(owned.map(e => e.cdpRequestId), ["12.1"]);
  const timeline = read();
  assert.deepEqual(timeline.map(x => x.kind), ["start","request","request","response","finished","request","failed","end"]);
  const [, previous, preflight, response, end, current, failed] = timeline;
  assert.equal(preflight.initiatorRequestId, previous.requestId);
  assert.equal(preflight.workspaceId, "ws_previous");
  assert.equal(preflight.originKey, current.originKey);
  assert.equal(response.resourceType, "Preflight");
  assert.equal(response.priority, "High");
  assert.equal(response.timestamp, 12.375);
  assert.equal(response.wallTime, 1_780_000_000.375);
  assert.equal(response.protocol, "http/1.1");
  assert.equal(response.httpStatus, 204);
  assert.equal(response.connectionId, 87);
  assert.equal(response.connectionReused, true);
  assert.equal(response.timing.sendStart, 135.9);
  assert.equal(response.timing.receiveHeadersStart, 239.8);
  assert.equal(response.timing.dnsStart, -1);
  assert.equal(end.encodedDataLength, 22);
  assert.equal(failed.permissionId, "per_first");
  assert.equal(failed.workspaceId, "ws_current");
  assert.equal(failed.errorCode, "ERR_ABORTED");
  assert.equal(failed.canceled, true);
  assert.equal(failed.timing, undefined);
  assert.doesNotMatch(JSON.stringify(timeline), /http:|45122|127\.0\.0\.1|PRIVATE/);
});

test("timeline distinguishes origins, redirect hops, cache, priority and monotonic-only timing", async t => {
  const { dir, read } = fixture(t);
  const { observe, close } = createNetworkTimeline({ dir });
  const requestId = "10.10";
  observe("Network.requestWillBeSentExtraInfo", { requestId, connectTiming: { requestTime: 12.131 },
    associatedCookies: ["PRIVATE"] });
  start(observe, requestId, "GET", summary);
  start(observe, requestId, "GET", "http://localhost:40192/health", {
    redirectResponse: { status: 302, headers: { Location: "PRIVATE" } },
    timestamp: 13, wallTime: undefined,
  });
  observe("Network.resourceChangedPriority", { requestId, timestamp: 13.1, newPriority: "Low" });
  observe("Network.requestServedFromCache", { requestId });
  observe("Network.responseReceived", { requestId, timestamp: 13.6, response: { status: 200 } });
  observe("Network.loadingFinished", { requestId, timestamp: 13.9 });
  const summaryStats = await close();
  assert.equal(await close(), summaryStats);
  assert.equal(summaryStats.openAtClose, 0);
  assert.equal(summaryStats.requests, 2);
  const rows = read().filter(x => x.requestId === requestId);
  assert.deepEqual(rows.map(x => x.hop), [0,0,0,0,1,1,1,1,1]);
  assert.equal(rows[1].connectTiming.requestTime, 12.131);
  assert.equal(rows[1].timestamp, undefined);
  assert.equal(rows[2].httpStatus, 302);
  assert.equal(rows[3].redirect, true);
  assert.notEqual(rows[0].originKey, rows[4].originKey);
  assert.equal(rows[7].priority, "Low");
  assert.equal(rows[7].fromCache, true);
  assert.equal(rows[7].wallTime, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

test("timeline does not log external requests, unknown routes, URL credentials, filenames, bodies or query strings", async t => {
  const { dir, read } = fixture(t);
  const { observe, close } = createNetworkTimeline({ dir });
  for (const url of [
    "https://example.org/workspaces", "http://PRIVATE@localhost:4128/workspace/ws_test/permission",
    "file:///home/PRIVATE", "ws://localhost/event", endpoint + "/PRIVATE",
  ]) start(observe, "10.9", "GET", url);
  start(observe, "10.2", "GET", endpoint + "/workspace/ws_test/artifacts/PRIVATE?sessionId=ses_PRIVATE");
  start(observe, "10.2", "GET", "https://example.org/workspaces", { redirectResponse: { status: 307 } });
  observe("Network.responseReceived", { requestId: "10.2", response: { status: 401 } });
  const stats = await close();
  assert.equal(stats.requests, 1);
  assert.equal(stats.responses, 1);
  assert.equal(stats.openAtClose, 0);
  assert.equal(read()[1].route, "/workspace/:id/artifacts/:id");
  assert.doesNotMatch(JSON.stringify(read()), /PRIVATE|example\.org|Authorization/);
});

test("timeline disk failure stays separate from case metrics and never truncates an existing record", async t => {
  const { dir } = fixture(t);
  const file = path.join(dir, "network-timeline.ndjson");
  writeFileSync(file, "existing");
  const collector = createCollector(dir);
  collector.setCase("OPS-C03", { workspaceId: "ws_current" });
  start(collector.onEvent, "10.9", "POST", approval);
  const stats = await collector.close();
  assert.equal(stats.writeErrors, 0);
  assert.equal(stats.networkTimeline.writeErrors, 1);
  assert.equal(stats.networkHealth.totalRequests, 1);
  assert.equal(readFileSync(file, "utf8"), "existing");
});
