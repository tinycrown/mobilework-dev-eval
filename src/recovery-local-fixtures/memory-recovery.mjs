import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, evidenceDir, selection] = process.argv.slice(2);
assert.ok(checkout && path.isAbsolute(checkout) && evidenceDir && path.isAbsolute(evidenceDir),
  "Usage: bun script <absolute test checkout> <absolute evidence directory> <first-request|account-isolation>");
assert.ok(["first-request", "account-isolation"].includes(selection), "unknown memory recovery case");
const acceptanceRequired = selection === "first-request";
const load = (file) => import(pathToFileURL(path.join(checkout, file)).href);
const memoryDir = "apps/app/src/react-app/domains/settings/mobilework/lib/";
const [{ preparePromptRequest, dispatchPrompt }, { acceptIdentitySnapshot }, memory, { runIncrementalMemoryUpdate }, store] =
  await Promise.all([
    load("apps/app/src/react-app/shell/session-route-prompt.ts"),
    load("apps/app/src/app/lib/execution-identity.ts"),
    load(memoryDir + "conversation-memory.ts"),
    load(memoryDir + "incremental-memory-run.ts"),
    load("apps/desktop/electron/mobilework/store.mjs"),
  ]);

await mkdir(evidenceDir, { recursive: true });
const storage = path.join(evidenceDir, "account-store");
const workspaceRoot = path.join(evidenceDir, "workspace");
await mkdir(workspaceRoot, { recursive: true });
store._setConfigDir(storage);

const DOC = "memory/conversation-memory";
const ENABLED = "memory/generation-enabled";
const ACCOUNTS = ["qa-memory-a", "qa-memory-b"];
const markers = { a: "MEM-QA-A-68273", b: "MEM-QA-B-19364", late: "MEM-QA-LATE-85162" };
const model = { providerID: "qa", modelID: "memory-fixture" };
const workspaceId = "ws_qa_memory";
let current;
let sequence = 0;
const bridgeCalls = [];
const hash = (data) => createHash("sha256").update(typeof data === "string" ? data : JSON.stringify(data)).digest("hex");
function switchAccount(accountId) {
  assert.ok(ACCOUNTS.includes(accountId));
  current = { accountId, authSessionId: "auth-" + ++sequence, identityGeneration: sequence };
  acceptIdentitySnapshot({ snapshotVersion: sequence, identity: current, operationId: null, phase: "idle", error: null });
  return current;
}

globalThis.window = {
  __MOBILEWORK_ELECTRON__: {},
  __MOBILEWORK__: {
    invoke: async (action, { accountId, path: key, fallback, value }, options) => {
      assert.ok(ACCOUNTS.includes(accountId), "unexpected account");
      assert.equal(accountId, current.accountId, "inactive test bridge account");
      assert.ok([DOC, ENABLED, "skills/registry.json"].includes(key), "unexpected scoped key");
      if (options) assert.deepEqual(options.expectedIdentity, current, "stale execution scope");
      const actual = path.relative(storage, store.accountDir(accountId));
      assert.equal(actual, path.join("data", accountId), "store isolation");
      const event = { accountId, key, action };
      bridgeCalls.push(event);
      if (action === "store:read") {
        const value = await store.readScoped(accountId, key, fallback);
        if (key === DOC) event.revision = hash(value);
        return { value };
      }
      assert.equal(action, "store:write");
      return { ok: await store.writeScoped(accountId, key, value) };
    },
  },
};

const result = {
  scope: "actual Electron scoped store and renderer first-send dispatch, injected boundary bridge and deterministic SDK messages",
  target: checkout,
  selection,
  acceptanceRequired,
  bun: Bun.version,
  startedAt: new Date().toISOString(),
  cases: [],
};

async function execute(id, check) {
  const readback = id === "MEM-REC-02-first-request-readback";
  const common = id === "MEM-REC-01-write-and-checkpoint";
  if (!common && readback !== acceptanceRequired) return { result: "not-run" };
  const entry = { id };
  try {
    entry.observations = await check();
    entry.result = "passed";
  } catch (error) {
    entry.result = "failed";
    entry.error = error.message;
  }
  result.cases.push(entry);
  console.log(JSON.stringify({ id, result: entry.result, error: entry.error }));
  return entry;
}

function sdkFixture({ marker, suffix, pause } = {}) {
  const branch = "ses_qa_curation_" + suffix;
  const source = "ses_qa_source_" + suffix;
  const sourceMessage = "msg_qa_source_" + suffix;
  const audit = { creates: [], requests: [], deletions: [] };
  let checkpoint = {};
  const client = { session: {
    create: async (params, options) => {
      audit.creates.push({ params, options });
      return { data: { id: branch, directory: workspaceRoot } };
    },
    promptAsync: async (params) => {
      audit.requests.push(params);
      if (pause) {
        pause.entered.resolve();
        await pause.resume.promise;
      }
      return {};
    },
    get: async ({ sessionID }) => {
      assert.equal(sessionID, source);
      return { data: { metadata: checkpoint } };
    },
    update: async ({ sessionID, metadata }) => {
      assert.equal(sessionID, source);
      checkpoint = metadata;
      return { data: { metadata } };
    },
    messages: async ({ sessionID }) => {
      if (sessionID === source) {
        return { data: [
          { info: { id: sourceMessage, role: "user", model }, parts: [{ type: "text", text: "保留长期偏好。" }] },
        ] };
      }
      assert.equal(sessionID, branch);
      return { data: [
        { info: { id: "msg_qa_summary_" + suffix, role: "assistant", time: { completed: 100 } }, parts: [{ type: "text", text: "长期偏好 " + marker }] },
      ] };
    },
    status: async () => ({ data: {} }),
    delete: async ({ sessionID }) => {
      audit.deletions.push(sessionID);
      return {};
    },
  } };
  return { branch, source, sourceMessage, audit, client };
}

async function firstRequest(sessionId, customInstruction = "") {
  const text = "请概括当前任务。";
  const eventsBefore = bridgeCalls.length;
  const calls = [];
  const prepared = await preparePromptRequest({
    workspaceId,
    sessionId,
    accountId: current.accountId,
    draft: { mode: "prompt", text, parts: [{ type: "text", text }], attachments: [] },
    workspaceRoot,
    systemPrompt: {
      client: null,
      hostInfo: null,
      agentForSend: null,
      prefs: { agentTone: "concise", customInstruction, tradingConcurrencyCap: 1 },
      promptText: text,
    },
  });
  await dispatchPrompt({
    client: { session: { promptAsync: async (params) => { calls.push(params); return {}; } } },
    workspaceId,
    sessionId,
    prepared,
    model,
    agent: "build",
    variant: null,
    mark: () => {},
    firstSend: true,
  });
  assert.equal(calls.length, 1, "SDK sends once");
  const wire = calls[0];
  assert.equal(wire.sessionID, sessionId);
  assert.equal(wire.messageID, prepared.promptRequest.messageID);
  assert.equal(wire.system, prepared.system);
  assert.ok(wire.system.length > 0);
  assert.ok(!Object.values(markers).some((marker) => JSON.stringify(wire.parts).includes(marker)));
  const documentReads = bridgeCalls.slice(eventsBefore).filter((entry) => entry.key === DOC && entry.action === "store:read");
  return {
    sessionId,
    requestCount: calls.length,
    requestMessageId: wire.messageID,
    systemFingerprint: hash(wire.system),
    systemBytes: Buffer.byteLength(wire.system),
    presentMarkers: Object.entries(markers).filter(([, marker]) => wire.system.includes(marker)).map(([name]) => name),
    memoryReads: documentReads.map(({ accountId, revision }) => ({ accountId, revision })),
    enablementReads: bridgeCalls.slice(eventsBefore).filter((entry) => entry.key === ENABLED && entry.action === "store:read").length,
    captureControlPresent: wire.system.includes("MEM-QA-POSITIVE-CONTROL-2950"),
  };
}

try {
  const identityA = switchAccount(ACCOUNTS[0]);
  const prepared = await execute("MEM-REC-01-write-and-checkpoint", async () => {
    assert.equal(await memory.readGenerationEnabled(current.accountId), true);
    const before = await memory.readMemoryDoc(current.accountId);
    const sdk = sdkFixture({ marker: markers.a, suffix: "a" });
    const update = await runIncrementalMemoryUpdate({
      loadCheckpoint: () => memory.readSessionMemoryCheckpoint(sdk.client, sdk.source, workspaceRoot),
      loadBatch: (checkpoint) => memory.fetchSessionMemoryBatch(sdk.client, sdk.source, workspaceRoot, checkpoint),
      generate: (batch) => memory.generateConversationMemory({
        client: sdk.client, accountId: current.accountId, expectedIdentity: identityA, workspaceRoot,
        sourceSessionId: sdk.source, transcript: batch.transcript, model: batch.model,
      }),
      saveCheckpoint: (id) => memory.writeSessionMemoryCheckpoint(sdk.client, sdk.source, workspaceRoot, id),
    });
    const after = await memory.readMemoryDoc(current.accountId);
    assert.equal(update, "updated");
    assert.notEqual(hash(before), hash(after));
    assert.ok(after.content.includes(markers.a));
    const checkpoint = await memory.readSessionMemoryCheckpoint(sdk.client, sdk.source, workspaceRoot);
    assert.equal(checkpoint, sdk.sourceMessage);
    assert.equal(sdk.audit.creates[0]?.params.metadata["mobilework.internal"], "memory");
    assert.deepEqual(sdk.audit.requests[0]?.tools, { "*": false });
    assert.deepEqual(sdk.audit.deletions, [sdk.branch]);
    return { beforeRevision: hash(before), afterRevision: hash(after), checkpoint,
      internalCreateCount: sdk.audit.creates.length, curationSubmitCount: sdk.audit.requests.length,
      internalDeleteCount: sdk.audit.deletions.length, storedMarkerPresent: true };
  });

  const target = await execute("MEM-REC-02-first-request-readback", async () => {
    assert.equal(prepared.result, "passed", "store/checkpoint prerequisite");
    const readback = await firstRequest("ses_qa_fresh_a");
    const canary = await firstRequest("ses_qa_canary_a", "MEM-QA-POSITIVE-CONTROL-2950");
    assert.ok(canary.captureControlPresent, "positive control reaches captured SDK system");
    assert.ok(!readback.captureControlPresent);
    return { ...readback, storageRevision: prepared.observations.afterRevision, positiveControl: true,
      observedReadAndInjection: readback.memoryReads.length > 0 &&
        readback.memoryReads.every(({ accountId }) => accountId === identityA.accountId) &&
        readback.memoryReads.some(({ revision }) => revision === prepared.observations.afterRevision) &&
        readback.presentMarkers.includes("a") };
  });
  if (target.result === "passed") {
    target.injectionAcceptance = target.observations.observedReadAndInjection ? "passed" : "not_met";
    target.acceptanceScope = "仅在产品契约要求新会话自动注入账号记忆时适用";
  }

  await execute("MEM-REC-03-generation-switch", async () => {
    assert.equal(prepared.result, "passed", "write prerequisite");
    const before = await memory.readMemoryDoc(current.accountId);
    await memory.writeGenerationEnabled(current.accountId, false);
    const generationEnabled = await memory.readGenerationEnabled(current.accountId);
    const writesBefore = bridgeCalls.filter(({ action, key }) => action === "store:write" && key === DOC).length;
    const dispatch = await firstRequest("ses_qa_disabled_a");
    const after = await memory.readMemoryDoc(current.accountId);
    assert.equal(generationEnabled, false);
    assert.deepEqual(after, before, "toggle preserves saved document");
    assert.ok(dispatch.presentMarkers.every((marker) => marker === "a"), "disabled generation must not mix account documents");
    assert.equal(bridgeCalls.filter(({ action, key }) => action === "store:write" && key === DOC).length, writesBefore,
      "disabled automatic generation cannot modify the stored document during the send");
    return { generationEnabled, revisionBefore: hash(before), revisionAfter: hash(after), dispatch };
  });

  await execute("MEM-REC-04-account-switch-and-reset", async () => {
    switchAccount(ACCOUNTS[1]);
    assert.deepEqual(await memory.readMemoryDoc(current.accountId), { content: "", updatedAt: null });
    assert.equal(await memory.readGenerationEnabled(current.accountId), true);
    const bDoc = await memory.writeMemoryDoc(current.accountId, "长期偏好 " + markers.b);
    const b = await firstRequest("ses_qa_fresh_b");
    assert.ok(!b.presentMarkers.includes("a"));
    switchAccount(ACCOUNTS[0]);
    const priorA = await memory.readMemoryDoc(current.accountId);
    assert.ok(priorA.content.includes(markers.a), "switch retained A state until explicit reset");
    await memory.clearMemoryDoc(current.accountId);
    const resetA = await memory.readMemoryDoc(current.accountId);
    assert.deepEqual(resetA, { content: "", updatedAt: null });
    assert.equal(await memory.readGenerationEnabled(current.accountId), false);
    const a = await firstRequest("ses_qa_reset_a");
    assert.deepEqual(a.presentMarkers, []);
    switchAccount(ACCOUNTS[1]);
    const bAfter = await memory.readMemoryDoc(current.accountId);
    assert.deepEqual(bAfter, bDoc, "reset A did not touch B");
    return { a, b, aRevisionBeforeReset: hash(priorA), aRevisionAfterReset: hash(resetA),
      bRevisionBefore: hash(bDoc), bRevisionAfter: hash(bAfter), defaultBGenerationEnabled: true };
  });

  await execute("MEM-REC-05-stale-curation-after-account-switch", async () => {
    const oldIdentity = switchAccount(ACCOUNTS[0]);
    await memory.writeGenerationEnabled(oldIdentity.accountId, true);
    const pause = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
    const sdk = sdkFixture({ marker: markers.late, suffix: "late", pause });
    const pending = memory.generateConversationMemory({
      client: sdk.client, accountId: ACCOUNTS[0], expectedIdentity: oldIdentity, workspaceRoot,
      sourceSessionId: sdk.source, transcript: "保留长期偏好。", model,
    });
    const reached = await Promise.race([pause.entered.promise.then(() => true), pending.then(() => false)]);
    assert.ok(reached, "curation driver reached submit boundary");
    switchAccount(ACCOUNTS[1]);
    const beforeB = await memory.readMemoryDoc(current.accountId);
    const writesBeforeResume = bridgeCalls.filter(({ action, key }) => action === "store:write" && key === DOC).length;
    pause.resume.resolve();
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    const afterB = await memory.readMemoryDoc(current.accountId);
    assert.deepEqual(afterB, beforeB);
    switchAccount(ACCOUNTS[0]);
    const afterA = await memory.readMemoryDoc(current.accountId);
    assert.deepEqual(afterA, { content: "", updatedAt: null });
    assert.equal(bridgeCalls.filter(({ action, key }) => action === "store:write" && key === DOC).length, writesBeforeResume);
    return { pendingCurationRejected: true, outcomeReason: outcome.reason, lateWrites: 0,
      aEmptyAfterResume: true, bRevisionUnchanged: true };
  });
} finally {
  result.finishedAt = new Date().toISOString();
  result.summary = {
    observedPass: result.cases.filter((row) => row.result === "passed").length,
    failures: result.cases.filter((row) => row.result === "failed").length,
    conditionalInjectionAcceptance: result.cases.find(({ id }) => id === "MEM-REC-02-first-request-readback")?.injectionAcceptance ?? "unverified",
  };
  const receipt = path.join(evidenceDir, "receipt.json");
  await writeFile(receipt, JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ receipt, ...result.summary }));
  if (result.summary.failures) process.exitCode = 1;
  else if (acceptanceRequired && result.summary.conditionalInjectionAcceptance !== "passed") process.exitCode = 2;
}
