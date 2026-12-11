import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fileDeliveryLabels, runRecoveryFileDesktop } from './recovery-file-desktop.mjs';
import { errorDetail, saveJson } from './storage.mjs';
import { resolveBun } from './runtime-tools.mjs';
import { findAcceptedPromptRequest, findPromptReceipt, findRoundReceipts, submissionReceiptLabel } from './submission-receipt.mjs';

const exec = promisify(execFile);
const spec = (caseId, title, transport, timeout, steps, expected) => ({
  case_id: caseId, title, driver: 'scenario', source: 'mobilework-full-chain', transport,
  input: { steps }, expected: { business: expected }, benchmark: { timeout_s: timeout },
});

export const fullChainCases = [
  spec('FLOW-SESSION-E2E', '真实桌面完整会话与交付', 'desktop', 370,
    '从新工作区草稿提交合成附件，关联首轮模型、工具及产物。在工作台预览、下载并续问。',
    '同 workspace 和 session 的每个阶段取得通过证据，包括提交、模型关联键及两轮不同的用户消息 ID。'),
  spec('FLOW-SESSION-LOOPBACK', '回环 Coder 完整会话、问答与交付', 'local', 170,
    '用隔离工作区服务上传附件，连接真实 Coder 与受控 HTTP/SSE 模型，经 SDK 执行并回答 question，交付后续问。',
    '通过同一 session 关联提交、模型、工具、问题答复及产物 SHA-256，第二轮从真实历史读回校验值。'),
];

export const desktopChainLabels = [
  '工作区已登记且草稿绑定到同一 workspaceId',
  '首轮草稿已加载本题合成附件',
  '首轮提交后观察到同一工作区与会话的用户消息',
  fileDeliveryLabels[0],
  '本题原轮有同一会话与父用户消息的模型终态',
  ...fileDeliveryLabels.slice(1),
  submissionReceiptLabel,
  '同一 workspaceId 和 sessionID 的提交与模型关联键已记录',
];

export const loopbackChainLabels = [
  '隔离工作区与 Coder 会话目录归属一致',
  '本题附件经工作区服务上传且字节一致',
  '同一会话经 SDK 受理首轮并持久化原用户消息',
  '模型循环执行原轮 read 工具并取得附件校验值',
  '原轮 question 请求、答复回执及工具结果一致',
  '原轮 write 和 result_file 成功登记同一产物',
  '工作区服务预览和下载与产物 SHA-256 一致',
  '同一 sessionID 续问关联新用户消息并得到原校验值',
  '同轮 SDK 回执、引擎消息、工具调用及模型请求可关联',
  submissionReceiptLabel,
];

const check = (label, status, detail) => ({ label, status, ...(detail ? { detail } : {}) });
const blocked = message => Object.assign(Error(message), { blocked: true });
const hasId = value => typeof value === 'string' && value.trim().length > 0;

function findTerminal(engineReceipt, first) {
  if (!first?.messageID || !first.sessionId || !first.assistant_message_id ||
      engineReceipt?.sessionId !== first.sessionId || engineReceipt.messageID !== first.messageID ||
      !Array.isArray(engineReceipt.messages)) return;
  const hasUser = engineReceipt.messages.some(message => message.role === 'user' &&
    message.sessionId === first.sessionId && message.id === first.messageID);
  if (!hasUser) return;
  return engineReceipt.messages.find(message => message.role === 'assistant' && message.id === first.assistant_message_id &&
    message.parentID === first.messageID && message.sessionId === first.sessionId && message.finish === 'stop' &&
    message.time?.completed && !message.error && hasId(message.model) && hasId(message.provider));
}

export function projectDesktopChecks({ row, milestones, engineReceipt, error }) {
  const first = row.turns[0];
  const workspaceId = row.workspaceId;
  const bound = hasId(workspaceId) && milestones.some(item => item.stage === 'workspace-ready' && item.workspaceId === workspaceId);
  const staged = bound && milestones.some(item => item.stage === 'attachments-staged' && item.workspaceId === workspaceId &&
    Array.isArray(item.files) && item.files.length === 1 && item.files[0] === 'attachment-fixture.txt');
  const match = staged && hasId(first?.sessionId) && hasId(first?.messageID) && milestones.some(item =>
    item.stage === 'user-message-observed' && item.workspaceId === workspaceId && item.index === 1 &&
    item.sessionId === first.sessionId && item.messageId === first.messageID);
  const terminal = match && findTerminal(engineReceipt, first);
  const source = row.special?.checks ?? [];
  const inherited = index => source.find(item => item.label === fileDeliveryLabels[index]) ?? check(fileDeliveryLabels[index], 'unverified');
  const steps = [
    check(desktopChainLabels[0], bound ? 'passed' : 'unverified'),
    check(desktopChainLabels[1], staged ? 'passed' : 'unverified'),
    check(desktopChainLabels[2], match ? 'passed' : 'unverified'),
    inherited(0),
    check(desktopChainLabels[4], terminal ? 'passed' : 'unverified', terminal ? terminal.provider + '/' + terminal.model : undefined),
    ...fileDeliveryLabels.slice(1).map((_, index) => inherited(index + 1)),
  ];
  const request = terminal && findAcceptedPromptRequest(row.workspace_network ?? [],workspaceId,first);
  const modelIds = terminal && engineReceipt.messages
    .filter(item => item.sessionId === first.sessionId && item.parentID === first.messageID && item.role === 'assistant')
    .map(item => ({ assistantId: item.id, modelCallId: item.modelCallId, traceId: item.traceId, spanId: item.spanId }))
    .filter(item => hasId(item.modelCallId) || /^[0-9a-f]{32}$/i.test(item.traceId ?? ''));
  const traceparent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(request?.traceparent ?? '');
  const linkedModel = traceparent && modelIds?.find(item => item.traceId?.toLowerCase() === traceparent[1].toLowerCase());
  const evidence=first?.trace_evidence;
  const backendTrace=request && evidence?.source==='backend-registries' && evidence.requestId===request.request_id &&
    evidence.records?.some(item => item.source==='engine-trace-registry.ndjson') &&
    evidence.records?.some(item => item.source==='model-trace-registry.ndjson' && item.modelCallId) &&
    (!traceparent || traceparent[1].toLowerCase()===evidence.traceId) ? evidence.traceId : null;
  const ids = request ? {
    workspaceId, sessionId: first.sessionId, messageId: first.messageID, httpStatus: request.http_status,
    cdpRequestId: request.request_id, operationId: request.operationId,
    operationIdSource: request.operation_id_source, productRequestId: request.productRequestId,
    transportTraceId: traceparent?.[1], engineModelIds: modelIds, linkedAssistantId: linkedModel?.assistantId,
    ...(backendTrace ? {backendTraceId:backendTrace,traceSource:'backend-registries',
      exactModelSpans:evidence.exactModelSpans ?? []} : {}),
  } : null;
  const receipts = findRoundReceipts(row, 2);
  const submitted = receipts && bound && hasId(first.sessionId) &&
    row.turns.every(turn => turn.engine_user_message_observed_at && turn.sessionId === first.sessionId) &&
    row.turns[0].messageID !== row.turns[1].messageID;
  steps.push(check(submissionReceiptLabel, submitted ? 'passed' : 'unverified',
    submitted ? undefined : '首发与续问需各有独立的服务端操作 ID，并与同会话中已持久化的用户消息对应。'));
  steps.push(check(desktopChainLabels.at(-1), linkedModel || backendTrace ? 'passed' : 'unverified',
    linkedModel ? undefined : backendTrace ? '按原轮 HTTP 204 与引擎、模型注册表共同确认。' :
      '当前首轮缺少可与原用户消息及 HTTP 204 关联的模型 traceId。'));
  if (error && !error.blocked && error.status !== 'precondition-unmet' && error.name !== 'AbortError' && error.name !== 'TimeoutError') {
    const followUpFailed = first?.status === 'completed' && row.turns[1]?.status === 'failed';
    const firstIncomplete = followUpFailed ? steps.findIndex(item => item.label === fileDeliveryLabels.at(-1) && item.status !== 'passed')
      : steps.findIndex((item, index) => index < 9 && item.status !== 'passed');
    if (firstIncomplete >= 0) {
      steps[firstIncomplete] = check(steps[firstIncomplete].label, 'failed', errorDetail(error).message);
      for (let index = firstIncomplete + 1; index < steps.length; index++) {
        if (steps[index].status === 'failed') steps[index] = { ...steps[index], status: 'unverified' };
      }
    }
  }
  const observedReceipts = row.turns.flatMap(turn => {
    const receipt = findPromptReceipt(row.workspace_network ?? turn.network ?? [], workspaceId, turn);
    return receipt ? [receipt] : [];
  });
  return { checks: steps, correlation: ids, submissionReceipts: observedReceipts,
    firstUnmet: steps.find(item => item.status !== 'passed')?.label ?? null };
}

async function recoverEngineReceipt(job, row) {
  const relative = row.turns[0]?.engine_receipt;
  if (!/^turns\/[0-9]+-engine\.json$/.test(relative ?? '')) return null;
  return readFile(path.join(job.folder, relative), 'utf8').then(JSON.parse).catch(() => null);
}

export async function updateDesktopEvidenceChecks(job,row) {
  if (job.case_id!=='FLOW-SESSION-E2E' || row.status!=='completed') return;
  const filename=path.join(job.folder,'full-chain.json');
  const report=JSON.parse(await readFile(filename,'utf8'));
  if (report.runId!==job.run_id || report.workspaceId!==row.workspaceId) return;
  const result=projectDesktopChecks({row,milestones:report.milestones,engineReceipt:await recoverEngineReceipt(job,row)});
  const recovered = row.flow_recovery;
  const lateFinalReply = recovered?.status === 'completed'
    ? (report.lateFinalReply ?? {
      turnIndex: recovered.turnIndex, confirmedAt: recovered.confirmed_at, previousFirstUnmet: report.firstUnmet,
    })
    : report.lateFinalReply;
  await saveJson(filename,{...report,...result,...(lateFinalReply ? {lateFinalReply} : {})});
  row.special.checks=result.checks;
}

async function runDesktop(job, row, context) {
  const milestones = [];
  let failure;
  try {
    await runRecoveryFileDesktop(job, row, {
      ...context,
      async onCheckpoint(stage, data) {
        milestones.push({ stage, ...data, at: Date.now() });
        await saveJson(path.join(job.folder, 'full-chain-progress.json'), { runId: job.run_id, milestones });
      },
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const engineReceipt = await recoverEngineReceipt(job, row);
    const result = projectDesktopChecks({ row, milestones, engineReceipt, error: context.signal.aborted ? null : failure });
    const report = {
      caseId: job.case_id, runId: job.run_id, workspaceId: row.workspaceId,
      ...result, milestones, failure: failure && errorDetail(failure),
    };
    await saveJson(path.join(job.folder, 'full-chain.json'), report);
    row.special = {
      ...row.special,
      scope: '真实桌面与工作区服务。同一会话的正常交付路径，question 和权限分支由独立链路验收。',
      checks: result.checks, artifacts: [...(row.special?.artifacts ?? []), 'full-chain.json'],
      missing: [...(row.special?.missing ?? [])],
    };
    if (milestones.length) row.special.artifacts.push('full-chain-progress.json');
    await context.save();
  }
}

export function assertLoopbackFlow(report) {
  if (report.infrastructure || report.flowStatus === 'blocked') {
    throw blocked(report.infrastructure || report.error || '回环工作区服务未能就绪');
  }
  if (!Number.isFinite(report.finishedAt)) throw blocked('回环进程未确认正常收尾');

  const turns = Array.isArray(report.turns) ? report.turns : [];
  const complete = hasId(report.workspaceId) && hasId(report.sessionId) && turns.length === 2 &&
    turns.every((turn, index) => turn?.index === index + 1 && turn.sessionId === report.sessionId &&
      hasId(turn.messageID) && hasId(turn.assistant_message_id) && turn.promptAccepted === true &&
      turn.status === 'completed' && Number.isFinite(turn.submitted_at) &&
      Number.isFinite(turn.ended_at) && turn.ended_at >= turn.submitted_at) &&
    new Set(turns.map(turn => turn.messageID)).size === 2 &&
    new Set(turns.map(turn => turn.assistant_message_id)).size === 2 &&
    turns[1].submitted_at >= turns[0].ended_at;
  if (complete && (report.flowStatus == null || report.flowStatus === 'completed')) return;
  const error = Error(report.error || '回环未取得同一会话首轮和续问的两个独立终态');
  if (report.flowStatus === 'timeout') error.name = 'TimeoutError';
  throw error;
}

async function runLoopback(job, row, { config, signal, save }) {
  const scope = '隔离工作区服务、真实 Coder/SDK、本地 HTTP/SSE 确定性模型、显式 question 答复及实际文件字节。';
  const name = 'full-chain-loopback.json';
  const executable = resolveBun(config);
  const childFile = fileURLToPath(new URL('./full-chain-loopback.mjs', import.meta.url));
  row.special = { scope, checks: [], artifacts: [], missing: [] };
  let childFailure;
  try {
    await exec(executable, [childFile, config.clientRoot, job.folder, job.run_id], {
      cwd: job.folder, signal, windowsHide: true, maxBuffer: 500_000,
    });
  } catch (error) { childFailure = error; }

  try {
    signal.throwIfAborted();
    const report = await readFile(path.join(job.folder, name), 'utf8').then(JSON.parse).catch(() => null);
    if (!report || report.runId !== job.run_id || !Array.isArray(report.checks)) {
      throw blocked('未取得本轮回环链路收据' + (childFailure?.code === 'ENOENT' ? '，请检查客户端随附的 Bun。' : '。'));
    }
    if (!(await lstat(path.join(job.folder, name))).isFile()) throw blocked('回环链路收据必须是本轮普通文件');
    row.special.artifacts.push(name);
    row.special.checks = loopbackChainLabels.map(label => report.checks.find(item => item.label === label) ?? check(label, 'unverified'));
    row.workspaceId = report.workspaceId;
    row.turns = Array.isArray(report.turns) ? report.turns : [];
    assertLoopbackFlow(report);
    if (childFailure && (childFailure.code !== 1 || row.special.checks.every(item => item.status === 'passed'))) {
      row.special.missing.push('回环进程未确认正常收尾');
      throw blocked('回环进程未确认正常收尾');
    }
  } finally { await save(); }
}

export async function runFullChain(job, row, context) {
  if (job.case_id === 'FLOW-SESSION-E2E') return runDesktop(job, row, context);
  if (job.case_id === 'FLOW-SESSION-LOOPBACK') return runLoopback(job, row, context);
  throw Error('未知完整链路用例 ' + job.case_id);
}
