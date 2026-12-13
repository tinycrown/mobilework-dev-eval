import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

const fields = ["sessionId","messageId","operationId","callId","modelCallId","traceId","spanId",
  "httpRequestId","cdpRequestId","permissionId","questionId","partId","upstreamTraceId","apiTraceId"];
const safeCase = value => typeof value === "string" && /^[A-Za-z0-9][\w-]{0,119}$/.test(value)
  && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value);
const safeId = value => typeof value === "string" && /^[\w.:-]{1,160}$/.test(value);
const eventsPath = "../../events.ndjson";
const backendPath = "../../backend.ndjson";

function newSource() {
  return { count: 0, firstSeq: null, lastSeq: null, ids: new Map() };
}
function addIds(bucket, values) {
  for (const key of fields) {
    const value = values?.[key];
    if (!safeId(value)) continue;
    if (!bucket.ids.has(key)) bucket.ids.set(key, new Set());
    bucket.ids.get(key).add(value);
  }
}
function asObject(map) {
  return Object.fromEntries([...map].map(([key, values]) => [key,[...values]]));
}
function directoryUnder(root, name) {
  const dir = path.join(root,name);
  try {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    const real = realpathSync(dir);
    return path.relative(root,real) === name ? real : null;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// Maintain only distinct IDs and counts. Timeline messages remain in the two append-only journals.
export function createTraceIndex(runDir) {
  const cases = new Map();
  function startCase(caseId) {
    if (safeCase(caseId) && !cases.has(caseId)) cases.set(caseId,new Map());
  }
  function observe(file, seq, item) {
    const sources = cases.get(item.caseId);
    if (!sources) return;
    let source;
    if (file === "backend.ndjson") source = "backend";
    else if (item.kind.startsWith("request") || ["redirect","response"].includes(item.kind)) source = "cdp-network";
    else if (item.kind === "stream") source = "cdp-stream";
    else if (item.kind.endsWith("-snapshot")) source = "test-turn";
    else if (item.kind.startsWith("renderer-")) source = "renderer-window";
    else return;
    if (!sources.has(source)) sources.set(source,newSource());
    const bucket = sources.get(source);
    bucket.count++; bucket.firstSeq ??= seq; bucket.lastSeq = seq;
    addIds(bucket,item.ids); addIds(bucket,item);
    addIds(bucket,{messageId:item.userMessageId});
    addIds(bucket,{messageId:item.assistantMessageId});
    for (const step of item.steps ?? []) addIds(bucket,step);
    if (source === "backend") {
      bucket.logFiles ??= new Map();
      const fileKey = item.sourceIndex + ":" + item.source;
      bucket.logFiles.set(fileKey,(bucket.logFiles.get(fileKey) ?? 0) + 1);
    }
  }
  function finish(stats) {
    const root = directoryUnder(realpathSync(runDir),"cases");
    const written = [];
    if (!root) return written;
    for (const [caseId,sources] of cases) {
      const dir = directoryUnder(root,caseId);
      if (!dir) continue;
      const merged = new Map(), bySource = {};
      for (const name of ["test-turn","cdp-network","cdp-stream","renderer-window","backend"]) {
        const bucket = sources.get(name) ?? newSource();
        for (const [key,values] of bucket.ids) {
          if (!merged.has(key)) merged.set(key,new Set());
          for (const value of values) merged.get(key).add(value);
        }
        bySource[name] = { records:bucket.count, firstSeq:bucket.firstSeq, lastSeq:bucket.lastSeq,
          ids:asObject(bucket.ids), ...(bucket.logFiles && { logFiles:Object.fromEntries(bucket.logFiles) }) };
      }
      const index = { schema:1, caseId, ids:asObject(merged), missingIds:fields.filter(k=>!merged.has(k)),
        backendRecords:bySource.backend.records, bySource, files:{events:eventsPath,
          backend:stats.events.backend ? backendPath : null}, backendSources:stats.backend.map(src=>({
            index:src.index, source:src.source, problem:src.problem,
            recordsForCase:bySource.backend.logFiles?.[src.index + ":" + src.source] ?? 0,
          })) };
      // New run folders have no index. Exclusive creation also rejects preexisting symlinks/files.
      writeFileSync(path.join(dir,"trace-index.json"),JSON.stringify(index,null,2),{flag:"wx",mode:0o600});
      written.push(caseId);
    }
    return written;
  }
  return { startCase, observe, finish };
}
