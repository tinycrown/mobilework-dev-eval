import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, output, executionId] = process.argv.slice(2);
assert(checkout && output, "Usage: bun render-stop-matrix.mjs <checkout> <new-result-directory>");
const root = path.resolve(checkout);
const load = (file) => import(pathToFileURL(path.join(root, "apps/app/src", file)).href);
const domain = "react-app/domains/session";
const [
  { installLocalStorageMock },
  { getReactQueryClient },
  { useSessionActivityStore },
  { applyEvent },
  { makeSyncEntry },
  { sessionRunFinalizer },
  { disposeStreamResources },
  { transcriptKey },
] = await Promise.all([
  load("test/helpers/mock-window.ts"),
  load("react-app/infra/query-client.ts"),
  load(domain + "/status/session-activity-store.ts"),
  load(domain + "/sync/event-router.ts"),
  load(domain + "/sync/sync-registry.ts"),
  load(domain + "/sync/session-run-finalizer.ts"),
  load(domain + "/sync/stream-lifecycle.ts"),
  load(domain + "/sync/sync-types.ts"),
]);

const oldText = "停止前正文。";
const newText = "新轮正常输出。";
const lateText = "旧轮迟到增量。";
const runId = executionId || randomUUID();
const mock = installLocalStorageMock();
const query = getReactQueryClient();
const activity = () => useSessionActivityStore.getState();
const turns = [
  { user: "msg_0123456789a0UserMessageAAAAAA", assistant: "msg_0123456789a0AssistantMessageA", part: "prt_0", text: oldText },
  { user: "msg_0123456789a1UserMessageAAAAAA", assistant: "msg_0123456789a1AssistantMessageA", part: "prt_1", text: newText },
];

function makeWorkspace(id, sessionId, suffix = "A") {
  const workspaceId = "qa-" + runId + "-" + id + "-" + suffix;
  const entry = makeSyncEntry({ workspaceId, baseUrl: "http://127.0.0.1:1" });
  entry.refs = 1;
  entry.trackedSessionRefs.set(sessionId, 1);
  const key = transcriptKey(workspaceId, sessionId);
  query.setQueryData(key, []);
  return { entry, key, sessionId, workspaceId };
}

function emit(scope, type, properties) {
  applyEvent(scope.entry, scope.workspaceId, { type, properties });
  scope.entry.flushDeltasNow?.();
}

function textFor(scope, index) {
  return (query.getQueryData(scope.key) ?? []).find((message) => message.id === turns[index].assistant)
    ?.parts.filter((part) => part.type === "text").map((part) => part.text).join("") ?? "";
}

function delta(scope, index, text) {
  const { assistant, part } = turns[index];
  emit(scope, "message.part.delta", {
    sessionID: scope.sessionId, messageID: assistant, partID: part, field: "text", delta: text,
  });
}

function begin(scope, index) {
  const turn = turns[index];
  const { workspaceId, sessionId } = scope;
  activity().beginRun(workspaceId, sessionId, turn.user);
  activity().markRunSubmitted(workspaceId, sessionId, turn.user);
  const created = Date.now() + index * 10;
  emit(scope, "message.updated", { info: {
    id: turn.user, role: "user", sessionID: sessionId, time: { created },
  } });
  emit(scope, "message.updated", { info: {
    id: turn.assistant, role: "assistant", sessionID: sessionId, parentID: turn.user,
    time: { created: created + 1 },
  } });
  emit(scope, "message.part.updated", { part: {
    type: "text", id: turn.part, sessionID: sessionId, messageID: turn.assistant, text: "",
  } });
  delta(scope, index, turn.text);
  assert.equal(textFor(scope, index), turn.text, "fixture did not apply valid delta");
}

async function finalize(scope) {
  activity().setRunStatus(scope.workspaceId, scope.sessionId, { type: "idle" });
  await sessionRunFinalizer.finalize(scope.entry, scope.workspaceId, scope.sessionId);
}

const stages = [
  { id: "SES-STOP-01", at: "stopped-idle", inject: "delta" },
  { id: "SES-STOP-02", at: "next-active", inject: "delta" },
  { id: "SES-STOP-03", at: "next-completed", inject: "delta" },
  { id: "SES-STOP-04", at: "next-active", inject: "part-update" },
  { id: "SES-STOP-05", at: "next-active", inject: "finished-message" },
  { id: "SES-STOP-06", at: "next-active", inject: "delta", workspaceIsolation: true },
  { id: "SES-STOP-07", at: "next-active", inject: "none" },
];

const results = [];
try {
  for (const test of stages) {
    const sessionId = "ses_" + randomUUID();
    const scope = makeWorkspace(test.id, sessionId);
    const alternate = test.workspaceIsolation ? makeWorkspace(test.id, sessionId, "B") : undefined;
    const row = { ...test, workspaceId: scope.workspaceId, sessionId, turns, records: [] };
    results.push(row);

    const capture = (label, selected = scope) => {
      const run = activity().getRun(selected.workspaceId, selected.sessionId);
      const stream = selected.entry.streamScopes.get(selected.sessionId);
      const streamScope = stream && { generation: stream.generation, phase: stream.phase, active: stream.active };
      const record = { label, streamScope, texts: [textFor(selected, 0), textFor(selected, 1)],
        generation: run.generation, phase: run.phase, outcome: run.outputOutcome };
      row.records.push(record);
      return record;
    };

    try {
      begin(scope, 0);
      activity().markRunUserStopped(scope.workspaceId, scope.sessionId);
      assert.equal(activity().getRun(scope.workspaceId, scope.sessionId).outputOutcome, "user-stopped");
      await finalize(scope);
      capture("stopped");
      if (test.at !== "stopped-idle") begin(alternate ?? scope, 1);
      if (test.at === "next-completed") {
        activity().markAssistantCompleted(scope.workspaceId, scope.sessionId, turns[1].user);
        await finalize(scope);
        assert.equal(activity().getRun(scope.workspaceId, scope.sessionId).phase, "idle");
      }
      const before = capture("before-injection");
      const alternateBefore = alternate && capture("workspace-B-before", alternate);
      if (test.at === "next-active") {
        const active = alternateBefore ?? before;
        assert.equal(active.generation, turns[1].user, "second run does not own the expected generation");
        assert.equal(active.phase, "responding", "second run never entered the active stage");
      }
      const current = turns[0];
      if (test.inject === "delta") {
        delta(scope, 0, lateText);
        capture("first-late-delta");
        delta(scope, 0, lateText);
      } else if (test.inject === "part-update") {
        emit(scope, "message.part.updated", { part: {
          type: "text", id: current.part, sessionID: sessionId, messageID: current.assistant, text: oldText + lateText,
        } });
      } else if (test.inject === "finished-message") {
        emit(scope, "message.updated", { info: {
          id: current.assistant, role: "assistant", sessionID: sessionId, parentID: current.user,
          finish: "stop", time: { created: 100, completed: 200 },
        } });
      }
      const after = capture("after-injection");
      const alternateAfter = alternate && capture("workspace-B-after", alternate);
      row.checks = {
        stoppedTextFrozen: after.texts[0] === before.texts[0],
        nextTextPreserved: after.texts[1] === before.texts[1],
        generationPreserved: after.generation === before.generation,
        phaseAndOutcomePreserved: after.phase === before.phase && after.outcome === before.outcome,
      };
      if (alternate) row.checks.workspaceBUnchanged = alternateBefore.texts[0] === ""
        && alternateAfter.texts[0] === alternateBefore.texts[0] && alternateAfter.texts[1] === newText
        && alternateAfter.generation === alternateBefore.generation && alternateAfter.phase === alternateBefore.phase
        && alternateAfter.outcome === alternateBefore.outcome;
      if (test.at === "next-active") {
        const active = alternate ?? scope;
        activity().markAssistantCompleted(active.workspaceId, active.sessionId, turns[1].user);
        const completed = capture("new-completion", active);
        await finalize(active);
        const finalized = capture("new-finalized", active);
        row.checks.nextRunCompletes = completed.outcome === "completed" && finalized.phase === "idle"
          && finalized.texts[1] === newText;
      }
      row.status = Object.values(row.checks).every(Boolean) ? "passed" : "failed";
    } catch (error) {
      row.status = "blocked";
      row.error = error.message;
    } finally {
      for (const active of [scope, alternate].filter(Boolean)) {
        disposeStreamResources(active.entry);
        for (const timer of active.entry.retainedSessionTimers.values()) clearTimeout(timer);
      }
      query.clear();
    }
  }
} finally {
  mock.restore();
}

const receipt = {
  runId, at: new Date().toISOString(), checkout: root,
  scope: "renderer event router and state stores using synthetic events, no network",
  results,
};
await mkdir(output, { recursive: true });
await writeFile(path.join(output, "result.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify(results.map(({ id, status, checks, error }) => ({ id, status, checks, error }))));
process.exitCode = results.every((row) => row.status === "passed") ? 0 : 1;
