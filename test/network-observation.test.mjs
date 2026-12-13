import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createCollector } from "../src/collector.mjs";

function capture(t, options) {
  const root = path.resolve(tmpdir());
  const dir = mkdtempSync(path.join(root, "mw-net-observation-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), root);
    assert(path.basename(dir).startsWith("mw-net-observation-"));
    rmSync(dir, { recursive: true, force: true });
  });
  const collector = createCollector(dir, options);
  collector.setCase("SES-02", { workspaceId: "ws_test" });
  let seq = 0;
  function request(method, route, status = 200, errorText, headers = {}, latencyMs = 1000) {
    const requestId = String(++seq);
    collector.onEvent("Network.requestWillBeSent", { requestId, timestamp: 1, request: {
      method, headers, url: "http://127.0.0.1:49321" + route + "?token=PRIVATE",
    } });
    if (status !== null) collector.onEvent("Network.responseReceived", {
      requestId, timestamp: 1 + latencyMs / 1000, response: { status, headers: {} },
    });
    collector.onEvent(errorText ? "Network.loadingFailed" : "Network.loadingFinished", {
      requestId, timestamp: 2 + latencyMs / 1000, errorText,
    });
    return requestId;
  }
  return { collector, request, events: () =>
    readFileSync(path.join(dir, "events.ndjson"), "utf8").trim().split("\n").map(JSON.parse) };
}

test("management and artifact endpoints retain static actions but hide dynamic names even when they look like API words", async t => {
  const { collector, request, events } = capture(t);
  const fixtures = [
    ["POST", "/workspaces/ws_test/activate", "/workspaces/:id/activate"],
    ["POST", "/workspaces/ws_test/prepare", "/workspaces/:id/prepare"],
    ["POST", "/workspaces/local", "/workspaces/local"],
    ["POST", "/workspace/ws_test/artifacts/resolve", "/workspace/:id/artifacts/resolve"],
    ["POST", "/workspace/ws_test/artifacts/register", "/workspace/:id/artifacts/register"],
    ["GET", "/workspace/ws_test/artifacts/resolve", "/workspace/:id/artifacts/:id"],
    ["GET", "/workspace/ws_test/artifacts/PRIVATE", "/workspace/:id/artifacts/:id"],
    ["GET", "/workspace/ws_test/inbox/status", "/workspace/:id/inbox/:id"],
    ["POST", "/workspace/ws_test/sessions/agent/context-usage", "/workspace/:id/sessions/:id/context-usage"],
    ["POST", "/workspace/ws_test/mobilecoder/sandbox/session/status/approval/reply",
      "/workspace/:id/mobilecoder/sandbox/session/:id/approval/:id"],
  ];
  for (const [method, route] of fixtures) request(method, route, 200, null, { "x-mw-session-id": "ses_test" });
  collector.noteRow("SES-02", { turns: [{ sessionId: "ses_test" }] });
  const { networkHealth } = await collector.close();
  const logged = events().filter(e => e.kind === "request").sort((a, b) => Number(a.cdpRequestId) - Number(b.cdpRequestId));
  assert.deepEqual(logged.map(e => e.route), fixtures.map(f => f[2]));
  assert.deepEqual(new Set(networkHealth.slowestRoutes.map(r => r.route)),
    new Set(fixtures.map(([method, , name]) => method + " " + name)));
  assert.doesNotMatch(JSON.stringify([logged, networkHealth]), /PRIVATE/);
});

test("host and activity streams stay visible in captured events and out of the slow route ranking", async t => {
  const { collector, request, events } = capture(t);
  collector.noteRow("SES-02", { turns: [{ sessionId: "ses_test" }] });
  const paths = ["/venusguard/api/v1/host/stream", "/activity/stream", "/workspace/ws_test/mobilecoder/event"];
  for (const route of paths) request("GET", route, 200, null, { "x-mw-session-id": "ses_test" });
  request("GET", "/workspace/ws_test/events");
  const { networkHealth } = await collector.close();
  assert.equal(networkHealth.totalRequests, 4);
  assert.ok(events().some(e => e.route === paths[0]));
  assert.deepEqual(networkHealth.slowestRoutes.map(r => r.route), ["GET /workspace/:id/events"]);
});

test("workspace GET totals distinguish missing responses and retain the maximum beyond the percentile sample cap", async t => {
  const { collector, request } = capture(t);
  for (let i=0; i<500; i++) request("GET", "/workspaces");
  request("OPTIONS", "/workspaces", 204);
  request("GET", "/workspaces", null, "net::ERR_ABORTED");
  collector.onEvent("Network.requestWillBeSent", { requestId:"late", timestamp:1,
    request:{method:"GET",url:"http://localhost:8020/workspaces",headers:{}} });
  collector.onEvent("Network.responseReceived", {requestId:"late",timestamp:9,response:{status:200,headers:{}}});
  collector.onEvent("Network.loadingFinished", {requestId:"late",timestamp:10});
  const { networkHealth } = await collector.close();
  assert.deepEqual(networkHealth.workspaceList, {route:"GET /workspaces", get:502, count:501,
    sampleCount:500,p50Ms:1000,p95Ms:1000,maxMs:8000});
});

test("each route keeps exact timings through 500 observations, then samples the entire stream", async t => {
  const draws = [];
  const { collector, request } = capture(t, {
    latencySampleIndex(n) {
      draws.push(n);
      // Replace the first 300 slots with late observations; reject the last, slowest one.
      return n === 801 ? 500 : n - 501;
    },
  });
  for (let i = 1; i <= 500; i++) {
    request("GET", "/workspaces", 200, null, {}, i);
    request("GET", "/mobilecoder/global/health", 200, null, {}, i);
  }
  assert.deepEqual(draws, []);
  for (let i = 0; i < 300; i++) request("GET", "/workspaces", 200, null, {}, 2400);
  request("GET", "/workspaces", 200, null, {}, 8500);
  const { networkHealth, observerErrors } = await collector.close();
  assert.equal(observerErrors, 0);
  assert.deepEqual(draws, Array.from({ length: 301 }, (_, i) => 501 + i));
  const sampled = { route: "GET /workspaces", count: 801, sampleCount: 500, p50Ms: 2400, p95Ms: 2400, maxMs: 8500 };
  assert.deepEqual(networkHealth.workspaceList, { get: 801, ...sampled });
  assert.deepEqual(networkHealth.slowestRoutes, [
    sampled,
    { route: "GET /mobilecoder/global/health", count: 500, sampleCount: 500, p50Ms: 250, p95Ms: 475, maxMs: 500 },
  ]);
});

test("a full reservoir replaces the selected slot, can replace it again, and skips an out-of-pool index", async t => {
  const slots = [499, 499, 500];
  const { collector, request } = capture(t, { latencySampleIndex: () => slots.shift() });
  for (let i = 1; i <= 500; i++) request("GET", "/workspaces", 200, null, {}, i);
  // Only the 500th slot changes, twice. Exactly one new zero should affect the ranks.
  for (const ms of [10_000, 0, 0]) request("GET", "/workspaces", 200, null, {}, ms);
  const { networkHealth } = await collector.close();
  assert.deepEqual(slots, []);
  assert.deepEqual(networkHealth.workspaceList, {
    route: "GET /workspaces", get: 503, count: 503, sampleCount: 500, p50Ms: 249, p95Ms: 474, maxMs: 10_000,
  });
});

test("window ERR_ABORTED includes a separate prompt 204 subset, without reclassifying owned errors or background requests", async t => {
  const { collector, request } = capture(t);
  collector.noteExistingWorkspaces({ total: 1, qaCount: 1, existingIds: ["ws_history"] });
  const prompt = "/workspace/ws_test/mobilecoder/session/ses_test/prompt_async";
  const abort = "net::ERR_ABORTED";
  const done = request("POST", prompt, 204, abort);
  collector.onEvent("Network.loadingFailed", { requestId: done, errorText: abort });
  request("POST", "/workspace/ws_history/mobilecoder/session/ses_old/prompt_async", 204, abort);
  request("POST", prompt, null, abort);
  request("POST", prompt, 503, abort);
  request("GET", prompt, 204, abort);
  request("POST", prompt.replace("prompt_async", "message"), 204, abort);
  request("POST", prompt, 204, "net::ERR_CONNECTION_RESET");
  request("POST", prompt, 204);
  request("OPTIONS", prompt, 204, abort);
  const snapshot = collector.snapshotHealth();
  const stats = await collector.close();
  for (const health of [snapshot, stats.networkHealth]) {
    assert.equal(health.errAbortedCount, 6);
    assert.equal(health.errAbortedAfterPrompt204Count, 2);
  }
  assert.equal(stats.networkHealth.backgroundTraffic.errAbortedCount, 1);
  assert.deepEqual(stats.requestOutcomes, { httpFailures: 1, networkFailures: 1, canceled: 4, canceledAfter204: 3 });
  assert.equal(stats.observedErrors, 2);
});
