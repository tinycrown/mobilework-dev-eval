import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function normalizeUsageRecord(usage, providerHint = '') {
  if (!usage || typeof usage !== 'object') return null;

  // OpenCode / Anthropic style: { input, output, reasoning, cache: { read, write } }
  if ('input' in usage || 'output' in usage || usage.cache) {
    const uncachedInput = asNumber(usage.input);
    const cacheRead = asNumber(usage.cache?.read);
    const cacheWrite = asNumber(usage.cache?.write);
    const output = asNumber(usage.output);
    const reasoning = asNumber(usage.reasoning);
    // In OpenCode/Anthropic traces, reasoning is already reflected in output when output > 0.
    const totalTokens = uncachedInput + cacheRead + cacheWrite + (output > 0 ? output : reasoning);
    return {
      uncachedInput,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      reasoningIncludedInOutput: output > 0 && reasoning > 0,
      totalTokens,
      providerNormalized: providerHint || 'opencode-additive',
    };
  }

  // OpenAI / proxy style: { prompt_tokens, completion_tokens, prompt_tokens_details: { cached_tokens }, completion_tokens_details: { reasoning_tokens } }
  if ('prompt_tokens' in usage || 'completion_tokens' in usage) {
    const promptTokens = asNumber(usage.prompt_tokens);
    const cacheRead = asNumber(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens);
    const cacheWrite = asNumber(usage.prompt_tokens_details?.cache_creation_tokens);
    // OpenAI prompt_tokens already includes cached_tokens.
    const uncachedInput = Math.max(0, promptTokens - cacheRead);
    const output = asNumber(usage.completion_tokens);
    const reasoning = asNumber(usage.completion_tokens_details?.reasoning_tokens);
    const totalTokens = asNumber(usage.total_tokens) || (uncachedInput + cacheRead + cacheWrite + output);
    return {
      uncachedInput,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      reasoningIncludedInOutput: output > 0 && reasoning > 0,
      totalTokens,
      providerNormalized: providerHint || 'openai-inclusive',
    };
  }

  return null;
}

export function classifyToolOrigin(tool) {
  if (!tool || typeof tool !== 'object') return 'unknown';
  const callId = String(tool.callID ?? tool.callId ?? tool.id ?? '').toLowerCase();
  const partId = String(tool.partID ?? tool.partId ?? tool.id ?? '').toLowerCase();
  const source = String(tool.source ?? tool.metadata?.source ?? tool.state?.metadata?.source ?? '').toLowerCase();
  const toolName = String(tool.tool ?? tool.name ?? '').toLowerCase();
  if (tool.synthetic === true || source === 'finalizer' || source === 'system' ||
      callId.startsWith('call_mobilework_result_') || partId.startsWith('prt_mobilework_result_') ||
      callId.includes('result-file-finalizer') || callId.startsWith('finalizer') || callId.startsWith('synthetic')) {
    return 'system_generated';
  }
  if (toolName === 'result_file' && tool.state?.metadata?.synthetic === true) {
    return 'system_generated';
  }
  if (toolName) return 'model_initiated';
  return 'unknown';
}

function isToolError(tool) {
  const status = String(tool?.state?.status ?? tool?.status ?? '').toLowerCase();
  if (status === 'error' || status === 'failed') return true;
  if (typeof tool?.exitCode === 'number' && tool.exitCode !== 0) return true;
  if (tool?.error || tool?.state?.error) return true;
  return false;
}

function toolErrorSignature(tool) {
  const name = String(tool?.tool ?? tool?.name ?? 'unknown').toLowerCase();
  const err = String(tool?.state?.error ?? tool?.error ?? '').trim().slice(0, 120);
  return name + '::' + err;
}

function emptyAccumulator() {
  return {
    steps: 0,
    failedRetrySteps: 0,
    unresolvedRetryReceipts: 0,
    specialModelRequests: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    usageRecords: 0,
    auxiliary: {
      calls: 0,
      titleCalls: 0,
      summaryCalls: 0,
      otherCalls: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
    tools: {
      total: 0,
      modelInitiated: 0,
      systemGenerated: 0,
      unknownSource: 0,
      failed: 0,
      consecutiveDuplicateErrors: 0,
    },
  };
}

function addUsage(acc, normalized) {
  if (!normalized) return;
  acc.usageRecords += 1;
  acc.uncachedInputTokens += normalized.uncachedInput;
  acc.cacheReadTokens += normalized.cacheRead;
  acc.cacheWriteTokens += normalized.cacheWrite;
  acc.outputTokens += normalized.output;
  acc.reasoningTokens += normalized.reasoning;
  acc.totalTokens += normalized.totalTokens;
}

function finalizeAccumulator(acc) {
  const promptTotal = acc.uncachedInputTokens + acc.cacheReadTokens;
  const cacheReadShare = promptTotal > 0
    ? Number((acc.cacheReadTokens / promptTotal).toFixed(4))
    : null;
  const totalTokensWithAuxiliary = acc.totalTokens + (acc.auxiliary?.totalTokens ?? 0);
  const auxiliaryOutputShare = (acc.outputTokens + (acc.auxiliary?.outputTokens ?? 0)) > 0
    ? Number(((acc.auxiliary?.outputTokens ?? 0) / (acc.outputTokens + (acc.auxiliary?.outputTokens ?? 0))).toFixed(4))
    : null;
  return {
    ...acc,
    totalTokensWithAuxiliary,
    auxiliaryOutputShare,
    cacheReadShare,
    cacheReadShareNote: 'cacheRead / (uncachedInput + cacheRead)，不等同于推理引擎物理 KV Cache 命中率',
  };
}

// observeEngine stores the original turn separately when a new message replaces it.
// Never use a result-supplied path as the root or read a workspace attachment.
async function loadRetryReceipt(runDir, caseId, turn) {
  const retry = turn.retry_recovery;
  const index = turn.index;
  if (!runDir || typeof caseId !== 'string' || !/^[\w-]+$/.test(caseId) ||
      !Number.isSafeInteger(index) || index < 1 || !turn.sessionId || !retry.first_message_id) return null;
  const name = String(index).padStart(2, '0') + '-engine.json';
  if (retry.first_engine_receipt !== 'turns/' + name) return null;
  const root = await realpath(runDir);
  const file = path.join(root, 'cases', caseId, 'turns', name);
  if (path.relative(file, await realpath(file)) !== '') return null;
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > 8 * 1024 * 1024) return null;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    // Windows lstat may omit the volume serial even though fstat reports it.
    if (info.ino !== stat.ino || (info.dev && info.dev !== stat.dev) || info.size !== stat.size ||
        !stat.isFile() || stat.nlink !== 1n) return null;
    const data = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const receipt = JSON.parse(data.toString('utf8'));
    if (receipt.sessionId !== turn.sessionId || receipt.messageID !== retry.first_message_id ||
        !Array.isArray(receipt.messages)) return null;
    const answers = receipt.messages.filter(m => m?.role === 'assistant' && m.id &&
      m.parentID === retry.first_message_id && (!m.sessionId || m.sessionId === turn.sessionId));
    if (!answers.length || (retry.first_assistant_id && !answers.some(m => m.id === retry.first_assistant_id))) return null;
    // Keep only the counters and identities needed for aggregation. A receipt
    // can contain large tool outputs which must not accumulate across cases.
    return answers.map(({ id, provider, tokens, parts }) => ({
      id, provider, tokens,
      parts: (parts ?? []).filter(p => p?.type === 'tool').map(p => ({
        type: 'tool', partId: p.id, callId: p.callId, name: p.name, status: p.status,
        exitCode: p.exitCode, error: p.error && String(p.error).slice(0, 120),
      })),
    }));
  } finally {
    await handle.close();
  }
}

// Keep the last snapshot for a given assistant or tool, without collapsing
// legitimate calls that merely have the same name or arguments.
function uniqueRecords(records, key) {
  const distinct = new Map();
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    distinct.set(key(record) || record, record);
  }
  return [...distinct.values()];
}

export function summarizeCaseModelEfficiency(row, receipts = new Map()) {
  const acc = emptyAccumulator();
  const turns = Array.isArray(row?.turns) ? row.turns : [];

  for (const turn of turns) {
    const retry = turn.retry_recovery;
    const first = retry?.first_attempt ?? retry?.first_error_usage ?? retry?.first_engine_receipt;
    const prior = receipts.get(turn) ?? (first && typeof first === 'object' ? [first] : []);
    if (typeof first === 'string' && !prior.length) acc.unresolvedRetryReceipts += 1;
    const steps = uniqueRecords([...prior, ...(Array.isArray(turn.steps) ? turn.steps : [])],
      step => step.id ?? step.modelCallId);
    const retrySteps = new Set(prior);
    for (const step of steps) {
      acc.steps += 1;
      const usage = normalizeUsageRecord(step.tokens ?? step.usage ?? step, step.providerID ?? step.provider);
      if (retrySteps.has(step)) acc.failedRetrySteps += 1;
      addUsage(acc, usage);
    }

    // Tool classification & consecutive duplicate error tracking within turn.
    const priorTools = prior.flatMap(m => Array.isArray(m.parts) ? m.parts.filter(p => p?.type === 'tool') : []);
    const tools = uniqueRecords([...priorTools, ...(Array.isArray(turn.tools) ? turn.tools : [])],
      tool => tool.callId ?? tool.callID ?? tool.partId ?? tool.partID ?? tool.id);
    let prevErrSig = null;
    for (const tool of tools) {
      acc.tools.total += 1;
      const origin = classifyToolOrigin(tool);
      if (origin === 'model_initiated') acc.tools.modelInitiated += 1;
      else if (origin === 'system_generated') acc.tools.systemGenerated += 1;
      else acc.tools.unknownSource += 1;

      if (isToolError(tool)) {
        acc.tools.failed += 1;
        const sig = toolErrorSignature(tool);
        if (prevErrSig && prevErrSig === sig) acc.tools.consecutiveDuplicateErrors += 1;
        prevErrSig = sig;
      } else {
        prevErrSig = null;
      }
    }
  }

  // Special model requests (e.g. BND-OPS-02)
  const specialRequests = Array.isArray(row?.special?.modelRequests) ? row.special.modelRequests : [];
  for (const req of specialRequests) {
    acc.specialModelRequests += 1;
    addUsage(acc, normalizeUsageRecord(req.usage ?? req.response?.usage ?? req.tokens, req.providerID));
  }

  // Special tool executions (when turns have no tools)
  const specialTools = Array.isArray(row?.special?.toolExecutions) ? row.special.toolExecutions : [];
  if (specialTools.length && acc.tools.total === 0) {
    let prevErrSig = null;
    for (const tool of specialTools) {
      acc.tools.total += 1;
      acc.tools.modelInitiated += 1;
      if (isToolError(tool)) {
        acc.tools.failed += 1;
        const sig = toolErrorSignature(tool);
        if (prevErrSig && prevErrSig === sig) acc.tools.consecutiveDuplicateErrors += 1;
        prevErrSig = sig;
      } else {
        prevErrSig = null;
      }
    }
  }

  // Auxiliary model calls (e.g. session title generation, message summary title)
  const auxRaw = [
    ...turns.flatMap(t => Array.isArray(t.auxiliary_calls) ? t.auxiliary_calls : []),
    ...(Array.isArray(row?.auxiliary_model_calls) ? row.auxiliary_model_calls : []),
  ];
  for (const call of uniqueRecords(auxRaw, c => c.id ?? c.modelCallId ?? c.requestId)) {
    const usage = normalizeUsageRecord(call.tokens ?? call.usage ?? call, call.providerID ?? call.provider);
    acc.auxiliary.calls += 1;
    const kind = String(call.kind ?? call.purpose ?? call.agent ?? '').toLowerCase();
    if (/summary/.test(kind)) acc.auxiliary.summaryCalls += 1;
    else if (/title/.test(kind)) acc.auxiliary.titleCalls += 1;
    else acc.auxiliary.otherCalls += 1;
    if (usage) {
      acc.auxiliary.uncachedInputTokens += usage.uncachedInput;
      acc.auxiliary.cacheReadTokens += usage.cacheRead;
      acc.auxiliary.outputTokens += usage.output;
      acc.auxiliary.totalTokens += usage.totalTokens;
    }
  }

  return finalizeAccumulator(acc);
}

export async function summarizeRunModelEfficiencyFromDisk(rows, runDir) {
  const receipts = new Map();
  for (const row of rows ?? []) {
    for (const turn of row.turns ?? []) {
      const retry = turn.retry_recovery;
      if (typeof retry?.first_engine_receipt !== 'string') continue;
      const answers = await loadRetryReceipt(runDir, row.case_id, turn).catch(() => null);
      if (answers) receipts.set(turn, answers);
    }
  }
  return summarizeRunModelEfficiency(rows, receipts);
}

export function summarizeRunModelEfficiency(rows, receipts) {
  const total = emptyAccumulator();
  const byCase = {};
  for (const row of rows ?? []) {
    const item = summarizeCaseModelEfficiency(row, receipts);
    byCase[row.case_id] = item;
    total.steps += item.steps;
    total.failedRetrySteps += item.failedRetrySteps;
    total.unresolvedRetryReceipts += item.unresolvedRetryReceipts;
    total.specialModelRequests += item.specialModelRequests;
    total.uncachedInputTokens += item.uncachedInputTokens;
    total.cacheReadTokens += item.cacheReadTokens;
    total.cacheWriteTokens += item.cacheWriteTokens;
    total.outputTokens += item.outputTokens;
    total.reasoningTokens += item.reasoningTokens;
    total.totalTokens += item.totalTokens;
    total.usageRecords += item.usageRecords;
    total.auxiliary.calls += item.auxiliary?.calls ?? 0;
    total.auxiliary.titleCalls += item.auxiliary?.titleCalls ?? 0;
    total.auxiliary.summaryCalls += item.auxiliary?.summaryCalls ?? 0;
    total.auxiliary.otherCalls += item.auxiliary?.otherCalls ?? 0;
    total.auxiliary.uncachedInputTokens += item.auxiliary?.uncachedInputTokens ?? 0;
    total.auxiliary.cacheReadTokens += item.auxiliary?.cacheReadTokens ?? 0;
    total.auxiliary.outputTokens += item.auxiliary?.outputTokens ?? 0;
    total.auxiliary.totalTokens += item.auxiliary?.totalTokens ?? 0;
    total.tools.total += item.tools.total;
    total.tools.modelInitiated += item.tools.modelInitiated;
    total.tools.systemGenerated += item.tools.systemGenerated;
    total.tools.unknownSource += item.tools.unknownSource;
    total.tools.failed += item.tools.failed;
    total.tools.consecutiveDuplicateErrors += item.tools.consecutiveDuplicateErrors;
  }
  return {
    overall: finalizeAccumulator(total),
    byCase,
  };
}
