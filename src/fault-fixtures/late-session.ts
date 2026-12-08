import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
type UIMessage = {id:string; parts:Array<{type:string; text?:string}>};
const [fixture, outputDir, appRoot, executionId] = process.argv.slice(2);
const product = (name:string) => import(pathToFileURL(path.join(appRoot, "apps/app/src", name + ".ts")).href);
const { installLocalStorageMock } = await product("test/helpers/mock-window");
const { getReactQueryClient } = await product("react-app/infra/query-client");
const { useSessionActivityStore } = await product("react-app/domains/session/status/session-activity-store");
const { applyEvent } = await product("react-app/domains/session/sync/event-router");
const { makeSyncEntry } = await product("react-app/domains/session/sync/sync-registry");
const { sessionRunFinalizer } = await product("react-app/domains/session/sync/session-run-finalizer");
const { disposeStreamResources } = await product("react-app/domains/session/sync/stream-lifecycle");
const { transcriptKey } = await product("react-app/domains/session/sync/sync-types");


assert(fixture && outputDir, "Usage: bun basic-late-session.ts stream-reply.json output-dir");
const bytes = readFileSync(fixture);
const chunks = JSON.parse(bytes.toString("utf8")).attempts[0].sse_data
  .map((row: any) => row.choices?.[0]?.delta?.content).filter(Boolean);
assert.equal(chunks.length, 3);
mkdirSync(outputDir, { recursive: true });
const caseExecutionId = executionId || "BND-SES-03-" + randomUUID();
const workspaceId = "ws-" + caseExecutionId, sessionId = "ses_" + randomUUID();
const connectionInstance = "in-process-" + randomUUID();
const turns = [0, 1].map(i => ({
  user: "msg_0123456789a" + i + "UserMessageAAAAAA",
  assistant: "msg_0123456789a" + i + "AssistantMessageA",
  part: "prt_" + i,
}));
const windowMock = installLocalStorageMock();
const entry = makeSyncEntry({workspaceId, baseUrl: "http://127.0.0.1:1"});
entry.refs = 1;
entry.trackedSessionRefs.set(sessionId, 1);
const query = getReactQueryClient();
const key = transcriptKey(workspaceId, sessionId);
query.setQueryData(key, []);
const activity = () => useSessionActivityStore.getState();
const events: object[] = [];
const textFor = (id: string) => query.getQueryData<UIMessage[]>(key)?.find(m => m.id === id)
  ?.parts.filter(p => p.type === "text").map(p => p.text).join("") ?? "";
function log(stage: string, index: number, payload = {}) {
  const run = activity().getRun(workspaceId, sessionId);
  events.push({sequence:events.length+1, time:new Date().toISOString(), stage, caseExecutionId, workspaceId, sessionId,
    connectionInstance, userMessageID:turns[index].user, messageID:turns[index].assistant, scope:entry.streamScopes.get(sessionId),
    generation:run.generation, phase:run.phase, outcome:run.outputOutcome, terminationIntent:run.terminationIntent,
    transcripts:turns.map(t => textFor(t.assistant)), ...payload});
}
function begin(i: number) {
  const turn = turns[i];
  activity().beginRun(workspaceId, sessionId, turn.user);
  activity().markRunSubmitted(workspaceId, sessionId, turn.user);
  for (const [id, role] of [[turn.user,"user"],[turn.assistant,"assistant"]]) {
    applyEvent(entry, workspaceId, {type:"message.updated", properties:{info:{
      id, role, sessionID:sessionId, parentID:role==="assistant"?turn.user:undefined, time:{created:Date.now()}}}});
  }
  applyEvent(entry, workspaceId, {type:"message.part.updated", properties:{part:{
    type:"text", id:turn.part, sessionID:sessionId, messageID:turn.assistant, text:""}}});
  log("begin", i);
}
function delta(i: number, value: string, stage: string) {
  const turn = turns[i];
  applyEvent(entry, workspaceId, {type:"message.part.delta",properties:{
    sessionID:sessionId, messageID:turn.assistant, partID:turn.part, field:"text", delta:value}});
  entry.flushDeltasNow?.();
  log(stage, i, {delta:value});
}
async function finalize(i: number) {
  activity().setRunStatus(workspaceId, sessionId, {type:"idle"});
  await sessionRunFinalizer.finalize(entry, workspaceId, sessionId);
  log("finalized", i);
}
let status = "failed", error: string | undefined;
try {
  begin(0);
  delta(0, chunks[0], "first-output");
  assert.equal(textFor(turns[0].assistant), chunks[0]);
  activity().markRunUserStopped(workspaceId, sessionId);
  log("stop", 0);
  assert.equal(activity().getRun(workspaceId, sessionId).outputOutcome, "user-stopped");
  await finalize(0);
  begin(1);
  delta(1, chunks[2], "new-turn-output");
  delta(0, chunks[1], "release-old-delta");
  delta(0, chunks[1], "replay-old-delta");
  activity().markAssistantCompleted(workspaceId, sessionId, turns[1].user);
  log("complete", 1);
  assert.equal(activity().getRun(workspaceId, sessionId).outputOutcome, "completed");
  await finalize(1);
  assert.equal(textFor(turns[1].assistant), chunks[2], "second message has incorrect content");
  assert.equal(textFor(turns[0].assistant), chunks[0], "stopped message changed after old deltas");
  status = "passed";
} catch (caught) {
  error = String(caught instanceof Error ? caught.stack : caught);
  process.exitCode = 1;
} finally {
  const result = {case_id:"BND-SES-03", caseExecutionId, status, error, scope:"public-renderer-in-process-controlled-event-replay",
    fixture:path.resolve(fixture), fixture_sha256:createHash("sha256").update(bytes).digest("hex"),
    sessionId, connectionInstance, events};
  writeFileSync(path.join(outputDir, "result.json"), JSON.stringify(result, null, 2), {flag:"wx"});
  console.log(JSON.stringify({caseExecutionId, status, error, outputDir}));
  disposeStreamResources(entry);
  for (const t of entry.retainedSessionTimers.values()) clearTimeout(t);
  query.clear();
  windowMock.restore();
}
