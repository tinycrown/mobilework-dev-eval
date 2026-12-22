import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, evidenceDir] = process.argv.slice(2);
assert(checkout && evidenceDir, "Usage: bun snapshot-lease.mjs <checkout> <evidence-directory>");
const root = path.resolve(checkout);
const folder = path.resolve(evidenceDir);
await mkdir(folder, { recursive: true });
const workspace = path.join(folder, "workspace");
const data = path.join(folder, "config");
await mkdir(workspace, { recursive: true });
await mkdir(data, { recursive: true });
process.chdir(folder);
process.env.MOBILEWORK_DATA_DIR = data;
process.env.MOBILEWORK_TOKEN_STORE = path.join(data, "tokens.json");
const load = (file) => import(pathToFileURL(path.join(root, file)).href);
const loadServerClient = async () => {
  try {
    return await load("apps/app/src/app/lib/mobilework-server.ts");
  } catch (error) {
    if (!["ENOENT", "ERR_MODULE_NOT_FOUND"].includes(error?.code) && !/Cannot find module/i.test(String(error?.message))) {
      throw error;
    }
    return load("apps/app/src/app/lib/openwork-server.ts");
  }
};
const [{ startEmbeddedServer }, serverClientModule] = await Promise.all([
  load("apps/server/src/embedded.ts"),
  loadServerClient(),
]);
const createServerClient = serverClientModule.createMobileworkServerClient ?? serverClientModule.createOpenworkServerClient;
assert.equal(typeof createServerClient, "function", "missing createMobileworkServerClient/createOpenworkServerClient export");

const workspaceId = "ws_recovery_fixture";
const sessionId = "ses_recovery_fixture";
const assistantId = "msg_recovery_fixture";
const marker = "QA-LEASE-" + randomUUID();
const token = randomUUID();
const steps = [];
const upstreamRequests = [];
let transport;
const engine = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const endpoint = new URL(request.url).pathname;
    upstreamRequests.push({ method: request.method, endpoint });
    const base = "/session/" + sessionId;
    if (endpoint === base) return Response.json({
      id: sessionId, title: "QA recovery fixture", directory: workspace, time: { created: 1, updated: 2 },
    });
    if (endpoint === base + "/message") return Response.json([{
      info: { id: assistantId, sessionID: sessionId, role: "assistant", parentID: "msg_original_fixture",
        finish: "stop", time: { created: 1, completed: 2 } },
      parts: [{ id: "prt_recovery_fixture", messageID: assistantId, sessionID: sessionId, type: "text", text: marker }],
    }]);
    if (endpoint === base + "/todo") return Response.json([]);
    if (endpoint === "/session/status") return Response.json({ [sessionId]: { type: "idle" } });
    return Response.json({ code: "fixture_not_found" }, { status: 404 });
  },
});

const configPath = path.join(folder, "server.json");
const baseUrl = "http://127.0.0.1:" + engine.port;
await writeFile(configPath, JSON.stringify({
  defaultWorkspaceBootstrap: { state: "completed" },
  authorizedRoots: [workspace],
  workspaces: [{ id: workspaceId, path: workspace, name: "QA lease fixture", workspaceType: "remote", baseUrl }],
}));
const boot = () => startEmbeddedServer({
  host: "127.0.0.1", port: 0, configPath, workspaces: [], manageOpencode: false, readOnly: true,
  token, hostToken: randomUUID(), requireRegistryEpoch: true, logRequests: false,
});
const client = (registryEpoch) => createServerClient({ baseUrl: transport.url, token, registryEpoch });
const evidence = { scope: "real embedded HTTP service and renderer HTTP adapters; isolated upstream snapshot fixture", steps, upstreamRequests, phase: "initial-service" };
try {
  transport = await boot();
  const first = await client().listWorkspaces();
  assert.ok(first.items.some((item) => item.id === workspaceId) && first.registryEpoch);
  const original = await client(first.registryEpoch).getSessionSnapshot(workspaceId, sessionId);
  steps.push({ name: "initial snapshot", sessionId: original.item.session.id, assistantId: original.item.messages[0].info.id });
  assert.equal(original.item.messages[0].parts[0].text, marker);
  evidence.phase = "restart";
  await transport.stop();
  transport = null;

  transport = await boot();
  evidence.phase = "old-lease";
  const beforeStale = upstreamRequests.length;
  await assert.rejects(client(first.registryEpoch).getSessionSnapshot(workspaceId, sessionId), (error) => {
    steps.push({ name: "old lease", http: error.status, causeCode: error.causeCode, currentEpochPublished: !!error.details?.registryEpoch, newEpoch: error.details?.registryEpoch });
    return error.status === 409 && error.causeCode === "registry_stale" && !!error.details?.registryEpoch;
  });
  assert.equal(upstreamRequests.length, beforeStale, "stale request reached upstream");
  evidence.phase = "fresh-lease";
  const fresh = await client().listWorkspaces();
  assert.ok(fresh.registryEpoch && fresh.registryEpoch !== first.registryEpoch);
  assert.equal(steps.find((step) => step.name === "old lease")?.newEpoch, fresh.registryEpoch,
    "409 current epoch disagrees with workspace list");

  const recovered = await client(fresh.registryEpoch).getSessionSnapshot(workspaceId, sessionId);
  steps.push({ name: "fresh snapshot", sessionId: recovered.item.session.id,
    assistantId: recovered.item.messages[0].info.id, contentMatched: recovered.item.messages[0].parts[0].text === marker });
  assert.deepEqual(recovered.item, original.item);
  assert.equal(upstreamRequests.filter((row) => row.method !== "GET").length, 0);
  assert.equal(upstreamRequests.filter((row) => row.endpoint === "/session/" + sessionId + "/message").length, 2);
  evidence.status = "passed";
  evidence.phase = "completed";
} catch (error) {
  evidence.status = evidence.phase === "initial-service" || evidence.phase === "restart" ? "blocked" : "failed";
  evidence.error = error.message;
  process.exitCode = 1;
} finally {
  await transport?.stop();
  engine.stop(true);
  const file = path.join(folder, "receipt.json");
  await writeFile(file, JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify({ file, status: evidence.status, phase: evidence.phase, steps, error: evidence.error }));
}
