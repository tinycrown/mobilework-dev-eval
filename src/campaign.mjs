import {collectModelStreams} from './model-streams.mjs';
import {logRoot} from './worker-failure.mjs';
import { nonDispatch } from './submission-receipt.mjs';
import path from 'node:path';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { prepareCases, gradeCase } from './cases.mjs';
import { prepareWebFixtures } from './web-fixtures.mjs';
import { createCollector } from './collector.mjs';
import { startCleanupTrace, auditCleanupStreams } from './cleanup-sse.mjs';
import { networkReport } from './network-report.mjs';
import { desktopEvidence, startupEvidence } from './desktop-send-evidence.mjs';
import { summarizeSends } from './perf-diagnostics.mjs';
import { existingTiming } from './dev-service-timing.mjs';
import { inspectProduct, compareBuild, requireDesktopRuntime, verifyDesktopRuntime } from './product.mjs';
import { alignResourceSamplesToCases } from './perf-align.mjs';
import { appendPerfHistory } from './perf-compare.mjs';
import { checkStartupWorkspaceCount, cleanPeriodicWorkspaces, promptAndCleanWorkspaces } from './workspace-cleanup-prompt.mjs';
import { createPerfSampler } from './perf-sampler.mjs';
import { startWorkerSampler, finishWorkerPerf } from './worker-perf.mjs';
import { startKernelController, collectKernelFiles } from './worker-kernel.mjs';
import { recordCpuTopology, decodeKernel } from './worker-kernel-analysis.mjs';
import { lockClient } from './lock.mjs';
import { isCdpUnavailable } from './lib-cdp.mjs';
import { cleanText, errorDetail, saveJson } from './storage.mjs';
import { writeReport } from './report.mjs';
import { orderDesktopJobs, trackDesktopFailures } from './desktop-batch.mjs';
import { pendingStartupStop } from './desktop-settlement.mjs';
import { settlementBudget } from './settlement-budget.mjs';
import { passesStrictCase } from './grade.mjs';
import { runSpecialCase } from './special-cases.mjs';
import { desktopFileRecoveryDrivers, desktopTransitionGuard, pendingAcceptedDesktopSettlement, pendingDesktopNavigation, pendingDesktopReplyRecovery, reconcileCapturedPromptReceipts } from './dev-observation.mjs';

const flowErrorStatuses = new Set(['failed','timeout','blocked','precondition-unmet']);

const usesDesktop = job => !job.special_driver || job.transport === 'desktop' ||
  (job.transport == null && !['BND-SES-03','BND-OPS-02','MEM-01','MEM-03','MOD-07'].includes(job.case_id));

export function approvalGrace(job,row,now) {
  if(!job.approval_grace_s || !['INT-02','INT-03'].includes(job.case_id) || row.approval_grace)return null;
  const turn=row.turns.at(-1);
  if(!turn?.messageID || !turn.sessionId || turn.status!=='running' || nonDispatch(turn) || turn.submission_http_status!==204 ||
     turn.submission_correlation==='ambiguous-http' || !turn.engine_user_message_observed_at ||
     turn.engine_terminal_observed_at || turn.stop_requested || turn.later_session_turn_pending)return null;
  const children=(turn.tools??[]).filter(t=>['subagent','task'].includes(t.name) && t.callId &&
    t.owner_sessionId===turn.sessionId && t.owner_messageID===turn.messageID && t.status==='running');
  if(children.length!==1)return null;
  const task=children[0],age=now-task.time?.start;
  const seconds=Math.min(60,job.approval_grace_s);
  if(!Number.isFinite(age) || age<0 || age>seconds*1000 || task.time.start<turn.submitted_at)return null;
  return {started_at:now,seconds,task_call_id:task.callId,task_started_at:task.time.start};
}

export function questionGrace(row,seconds,now) {
  const turn=row.turns.at(-1), pending=turn?.pending_question;
  if (!pending?.callID || !pending.messageID || row.question_grace || turn.status!=='running' ||
      !turn.messageID || !turn.sessionId || nonDispatch(turn) || turn.submission_http_status!==204 ||
      turn.submission_correlation==='ambiguous-http' || !turn.engine_user_message_observed_at ||
      turn.engine_terminal_observed_at || turn.stop_requested || turn.later_session_turn_pending ||
      turn.question_timeout || turn.abortReceipt) return null;
  const event=turn.question_events?.find(e=>e.status==='waiting' && !e.timed_out_at &&
    e.userMessageID===turn.messageID && e.messageID===pending.messageID && e.callID===pending.callID);
  const age=now-event?.detected_at;
  if (!Number.isFinite(age) || age<0 || age>=seconds*1000) return null;
  return {started_at:now,seconds:(seconds*1000-age)/1000,call_id:event.callID,detected_at:event.detected_at};
}

function caseDeadline(job,row,questionSeconds) {
  const base=AbortSignal.timeout(job.timeout_s*1000);
  const controller=new AbortController();
  let timer;
  const expire=()=>controller.abort(base.reason);
  function onDeadline() {
    // A question detected near the case limit keeps only its original remaining time.
    const now=Date.now(), pending=questionGrace(row,questionSeconds,now);
    const grace=pending ?? approvalGrace(job,row,now);
    if (!grace) return expire();
    if (pending) row.question_grace=grace;
    else row.approval_grace=grace;
    timer=setTimeout(expire,Math.round(grace.seconds*1000));
  }
  base.addEventListener('abort',onDeadline,{once:true});
  return {signal:controller.signal,dispose(){
    base.removeEventListener('abort',onDeadline);
    clearTimeout(timer);
  }};
}

function initialRow(job) {
  return { case_id:job.case_id, title:job.title, run_id:job.run_id, status:job.blockedReason ? 'blocked' : 'planned',
    blockedReason:job.blockedReason ?? null, scenario:job.scenario_id, permission_mode:job.permission_mode,
    workspace:job.workspace, output_dir:job.output_dir, prompts:job.prompts, turns:[], transport:job.transport ?? null };
}

function enrichTurns(job, row) {
  for (const [i, turn] of row.turns.entries()) {
    turn.prompt ??= job.prompts[i] ?? null;
    turn.first_visible_ms = turn.first_visible_observed_at && turn.submitted_at ? turn.first_visible_observed_at - turn.submitted_at : null;
    turn.duration_ms = turn.ended_at && turn.started_at ? turn.ended_at - turn.started_at : null;
  }
}

async function grade(job,row) {
  try { row.grading = await gradeCase(job,row); }
  catch (error) { row.grading = {business:'unverified',evidence:'partial',checks:[],missing:['评分器异常'],error:errorDetail(error)}; }
}

function desktopFlowConfirmed(job,row) {
  const final=row.turns.at(-1);
  if(job.special_driver==='INT-01'){
    return row.turns.length===1 && final?.status==='completed' && final.submit_channel==='desktop-loopback-engine' &&
      Number.isFinite(final.engine_user_message_verified_at) && Number.isFinite(final.engine_terminal_verified_at) &&
      !pendingDesktopNavigation(row);
  }
  const canSettleWithoutProse=!job.special_driver && !job.scenario_id &&
    row.flow_recovery?.status==='completed' && row.flow_recovery.turnIndex===final?.index &&
    final?.desktop_settlement_readback?.renderer_confirmed===true &&
    final.desktop_settlement_readback.finish==='stop' && !final.desktop_settlement_readback.engine_error;
  return (!job.special_driver || job.special_driver==='INT-05' || desktopFileRecoveryDrivers.has(job.special_driver)) &&
    job.prompts.length>0 && row.turns.length===job.prompts.length &&
    row.turns.every(turn=>turn.status==='completed' && (turn.desktop_reply_readback?.status==='confirmed' ||
      (turn===final && canSettleWithoutProse))) &&
    !pendingDesktopNavigation(row);
}

export const modelProxyRequiredCases = new Set(['BND-OPS-02', 'MOD-07', 'MEM-01', 'MEM-03']);

function isLocalPortOpen(port, timeoutMs = 1000) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export async function runCampaign(config, {mode='run', signal=new AbortController().signal, log=console.log,
  connect, inspect=inspectProduct, resolveRuntime, baseline, strict=false, approvalAssist=Boolean(config.approvalAssist), maxFlowErrors,
  lateRecoveryTimeoutMs=180_000, lateRecoveryMaxMs, lateRecoveryPollMs=2_000}={}) {
  if (maxFlowErrors !== undefined && (!Number.isSafeInteger(maxFlowErrors) || maxFlowErrors < 1)) {
    throw Error('流程错误上限须为正整数');
  }
  await mkdir(config.outputDir,{recursive:true});
  const stamp = new Date().toISOString().replace(/[:.]/g,'-');
  const runDir = await mkdtemp(path.join(config.outputDir,stamp+'-'));
  log('本次记录 ' + runDir);
  const state = { runId:path.basename(runDir), mode, status:'checking', started_at:Date.now(), endpoint:config.cdpUrl,
    dataset:config.datasetRoot, selected:config.caseIds, output:runDir, platform:process.platform+'-'+process.arch,
    exitGate:strict?'strict':'workflow', approvalAssist:Boolean(approvalAssist), questionMode:config.questionMode ?? 'first', desktopModel:config.desktopModel??null,
    questionTimeoutSeconds:config.questionTimeoutSeconds ?? 60 };
  const rows = [];
  const persistReport = () => writeReport(runDir,state,rows,{plan:config.validationPlan,baseline});
  let jobs = [], client, collector, release, finalReport, perfSampler, webFixtures;
  let workerObserver,kernel;
  let finishCleanupTrace, cleanupTrace, captureGap=false;
  const workerSince=Date.now();
  let sdkRoot;
  async function closeDesktop() {
    const closing = client;
    client = undefined;
    try { await closing?.close(); } catch (error) { state.disconnectError = errorDetail(error); }
  }
  await persistReport();
  try {
    state.product = await inspect(config,{live:mode!=='plan',signal});
    if (mode !== 'probe') {
      webFixtures=await prepareWebFixtures(config,mode);
      if (webFixtures) {
        config={...config,webBaseUrl:webFixtures.url};
        log((mode==='plan'?'网页素材已检查，实跑时启动 ':'本批网页测试服务已启动 ')+webFixtures.url);
      }
      if (!config.validationPlan || config.caseIds.length) jobs = orderDesktopJobs(await prepareCases(config,runDir));
      state.selected = jobs.map(job=>job.case_id);
      state.dataset_sha256 = jobs.find(job=>job.catalog_sha256)?.catalog_sha256 ?? null;
      state.recovery_catalog_sha256 = jobs.find(job=>job.recovery_catalog_sha256)?.recovery_catalog_sha256 ?? null;
      state.builtin_catalog_sha256 = jobs.find(job=>job.builtin_catalog_sha256)?.builtin_catalog_sha256 ?? null;
      const adjustments=jobs.map(job=>job.prompt_adjustment).filter(Boolean);
      if(adjustments.length)state.promptAdjustments=adjustments;
      for (const job of jobs) {
        const row = initialRow(job);
        rows.push(row);
        if (row.blockedReason) await grade(job,row);
        await saveJson(job.result_path,row);
      }
      const proxyCases = jobs.filter(job => !job.blockedReason && modelProxyRequiredCases.has(job.case_id)).map(job => job.case_id);
      if (proxyCases.length) {
        const portFile = state.product?.modelProxyPortFile;
        const portText = portFile ? await readFile(portFile, 'utf8').catch(() => null) : null;
        const portNum = portText ? Number(portText.trim()) : NaN;
        if (mode!=='plan' && state.product?.runtimeBindingError) {
          const message='运行实例未绑定，无法判断模型代理端口。'+state.product.runtimeBindingError;
          (state.preflightWarnings ??= []).push({code:'MODEL_PROXY_PREFLIGHT_UNBOUND',cases:proxyCases,message});
          log(message);
        } else if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
          const warning = '前置提示：' + proxyCases.join('、') + ' 依赖客户端本地模型代理端口（当前未检测到有效 model-proxy-port，直连模式下这些用例将受阻）。';
          (state.preflightWarnings ??= []).push({ code: 'MODEL_PROXY_PREFLIGHT_MISSING', cases: proxyCases, message: warning });
          log(warning);
        } else if (!await isLocalPortOpen(portNum)) {
          const warning = '前置提示：' + proxyCases.join('、') + ' 检测到残留代理端口 ' + portNum + ' 但本机拒绝连接，直连模式下这些用例将受阻。';
          (state.preflightWarnings ??= []).push({ code: 'MODEL_PROXY_PREFLIGHT_UNREACHABLE', cases: proxyCases, port: portNum, message: warning });
          log(warning);
        }
      }
      await persistReport();
    }
    if (mode === 'plan') state.status='planned';
    else if (config.validationPlan && !jobs.length) {
      state.status='blocked';
      state.error={message:'当前执行范围没有可运行用例，详见未运行的链路检查点。'};
    }
    else if (mode==='run' && rows.length && rows.every(row=>row.blockedReason)) {
      state.status='blocked';
      state.error={message:'所选用例均缺少专项驱动，详见逐题记录。'};
    } else {
      const needsDesktop=jobs.some(job=>!job.blockedReason && usesDesktop(job));
      if (mode==='probe' || needsDesktop) requireDesktopRuntime(state.product);
      const verifyRuntime=scope=>verifyDesktopRuntime(config,state.product,scope,resolveRuntime);
      const logFiles=[...new Set([...state.product.traceFiles,...config.logFiles])];
      collector=createCollector(runDir,{desktopRuntime:state.product.desktopRuntime,logFiles,productTraceFiles:state.product.traceFiles,
        readMessageConflict:(id,origin)=>client?.readMessageConflict?.(id,origin)});
      perfSampler=createPerfSampler({
        runDir,
        enabled: mode === 'run' && Boolean(config.perf),
        intervalMs: config.perfIntervalMs ?? 5000,
        cooldownSeconds: config.perfCooldownSeconds ?? [],
        getDesktopRuntime: needsDesktop ? () => state.product?.desktopRuntime ?? null : undefined,
        readCdpMetrics: needsDesktop ? opts => client?.healthy ? client.readPerformanceMetrics?.(opts) : null : undefined,
        isCdpBusy: () => Boolean(client?.interacting),
      });
      try { await perfSampler.start(); } catch { /* perf never blocks business run */ }
      if (needsDesktop && mode==='run' && config.workerPerf) {
        try { workerObserver=await startWorkerSampler(state.product.desktopRuntime); }
        catch { state.workerPerf={status:'sampler-unavailable'}; }
        if(config.workerKernel && jobs.some(j=>!j.blockedReason && !j.special_driver)) {
          kernel=await startKernelController({signal,log}).catch(()=>({status:'controller-error'}));
          state.workerKernel={status:kernel.status};
          log('Windows WPR '+kernel.status);
          if(kernel.status==='ready')await recordCpuTopology(runDir).catch(()=>log('未取得处理器分组，逻辑核仅按编号统计'));
          else log('未能开启内核录制，仅保留其余采集通道。');
        }
      }
      let permanentDesktopError, lastConnectError, originalDesktop, workspaceCleanupChecked = false;
      async function getDesktop(attachSignal=signal) {
        attachSignal.throwIfAborted();
        if (permanentDesktopError) throw permanentDesktopError;
        if (client?.healthy === false) await closeDesktop();
        if (client) return client;
        try {
          release ??= await lockClient(config.cdpUrl);
          attachSignal.throwIfAborted();
          const connectDev=connect ?? (await import('./dev-client.mjs')).connectDev;
          log('正在连接现有 dev 客户端 ' + config.cdpUrl);
          client=await connectDev({...config,runDir,product:state.product,approvalAssist:Boolean(approvalAssist),captureFirstSend:mode==='run' && config.captureFirstSend!==false}, {
            signal,attachSignal,onEvent:(method,params)=>collector.onEvent(method,params),
            onWorkspacesObserved: inv => {
              collector.noteExistingWorkspaces?.(inv);
              if (!state.workspaceInventory) {
                state.workspaceInventory = { total: inv.total, qaCount: inv.qaCount };
                if (inv.qaCount > 10) {
                  log('警告：开发客户端已累计 ' + inv.qaCount + ' 个历史 QA 测试工作区（总计 ' + inv.total + ' 个），建议清理或重置 dev userDataDir。');
                }
              }
            },
          });
          attachSignal.throwIfAborted();
          if (client.healthy === false) throw Object.assign(Error('CDP 连接已断开'), {code:'CDP_CONNECTION_LOST'});
          // Login may take minutes. Recheck the actual listener before trusting the window.
          await verifyRuntime(attachSignal);
          const target = client.targetInfo;
          state.buildVerification = compareBuild(state.product, target?.build);
          if (Object.values(state.buildVerification).includes(false)) {
            if (!originalDesktop) state.target = target;
            throw Error('当前 dev 窗口报告的版本或提交与 clientRoot 不一致');
          }
          const binding = client.connectionBinding;
          // A replacement must belong to the same inspected window, login and service.
          // Keep the binding in memory because it includes account and login identifiers.
          if (originalDesktop && (!originalDesktop.binding ||
            !isDeepStrictEqual(binding, originalDesktop.binding) ||
            target?.rendererBundle !== originalDesktop.rendererBundle ||
            !isDeepStrictEqual(target?.build, originalDesktop.build))) {
            throw Object.assign(Error('重新连接时无法确认原测试窗口的版本、登录身份或工作区服务'), {
              code:'DESKTOP_TARGET_CHANGED',
            });
          }
          if (originalDesktop) captureGap=true;
          originalDesktop ??= {
            binding: Array.isArray(binding) && binding.length && binding.every(value => value != null && value !== '')
              ? [...binding] : null,
            build: target?.build && { ...target.build },
            rendererBundle: target?.rendererBundle,
          };
          state.target = target;
          if (workerObserver) workerObserver.accountId=binding?.[3];
          sdkRoot=logRoot(state.product,binding?.[3]);
          lastConnectError = undefined;
          if (mode === 'run' && !workspaceCleanupChecked) {
            workspaceCleanupChecked = true;
            if (config.cleanupNetlog && config.cleanWorkspaces!==false && config.cleanWorkspaceEvery!==0) {
              try {
                finishCleanupTrace=await startCleanupTrace(config,state.product.desktopRuntime,
                  client.workspaceServiceOrigin,attachSignal);
                log('已开始工作区 SSE 连接占用采集。');
              } catch {
                state.cleanupNetlog={status:'unavailable'};
                log('工作区 NetLog 不可用，仅记录 CDP 事件。请检查 QA 实例和 Tracing 会话。');
              }
            }
            state.workspaceCleanup = await promptAndCleanWorkspaces({
              client,
              config,
              verifyRuntime,
              signal: attachSignal,
              log,
            });
          } else if (mode === 'probe' && !workspaceCleanupChecked) {
            workspaceCleanupChecked = true;
            const summary = await checkStartupWorkspaceCount({ client, config, signal: attachSignal, log });
            if (summary) state.workspaceInventory = { total: summary.total, qaCount: summary.qaTotal };
          }
          return client;
        } catch (error) {
          if (!originalDesktop && error.targetInfo) state.target = error.targetInfo;
          if (attachSignal.aborted) {
            await closeDesktop();
            attachSignal.throwIfAborted();
          }
          lastConnectError = Object.assign(error, {blocked:true});
          if (!isCdpUnavailable(error) && !['CDP_CONNECT_TIMEOUT','WORKSPACE_RENDERER_NOT_READY'].includes(error.code)) {
            permanentDesktopError = lastConnectError;
          }
          await closeDesktop();
          throw lastConnectError;
        }
      }
      if (mode==='probe') await getDesktop();
      let pendingDesktop;
      async function recheckDesktop(scope,{reconnect=true,late=false}={}) {
        if (!pendingDesktop) return;
        const {job,row,save}=pendingDesktop;
        try {
          const desktop=reconnect ? await getDesktop(scope) : client;
          if (desktop?.healthy===false) return;
          if (!await desktop?.reconcileTransition?.(job,row,{signal:scope,save,late})) return;
          signal.throwIfAborted();
          row.desktop_transition_guard={...row.desktop_transition_guard,status:'resolved',confirmed_at:Date.now()};
          if (row.flow_recovery?.status==='completed' && desktopFlowConfirmed(job,row)) {
            const applicable=desktopFileRecoveryDrivers.has(job.special_driver);
            let verified=true;
            if (applicable) {
              try {
                const { completeRecoveredFileDesktop } = await import('./recovery-file-desktop.mjs');
                verified=await completeRecoveredFileDesktop(job,row);
              } catch(error) {
                verified=false;
                row.flow_recovery.driver_error=errorDetail(error);
              }
            }
            if (verified) {
              row.flow_recovery.original_case={status:row.status,ended_at:row.ended_at,error:row.error,reason:row.reason};
              row.status='completed';
              row.ended_at=row.flow_recovery.confirmed_at??Date.now();
              delete row.error;
              delete row.reason;
              if (job.special_driver==='FLOW-SESSION-E2E') {
                const { updateDesktopEvidenceChecks } = await import('./full-chain.mjs');
                await updateDesktopEvidenceChecks(job,row);
              }
            }
          } else {
            const settledTurn = row.turns?.at(-1);
            if (settledTurn?.desktop_settlement_readback?.reason === 'route-changed' &&
                Number.isFinite(settledTurn.ended_at) && (!Number.isFinite(row.ended_at) || settledTurn.ended_at > row.ended_at)) {
              row.interrupted_at ??= row.ended_at;
              row.ended_at = settledTurn.ended_at;
            }
          }
          await grade(job,row);
          await save();
          delete state.desktopTransitionGuard;
          delete state.error;
          pendingDesktop=undefined;
          log('['+job.case_id+'] 已确认原桌面状态');
        } catch (error) {
          if (error.code==='DESKTOP_TARGET_CHANGED') {
            permanentDesktopError=Object.assign(error,{blocked:true});
            await closeDesktop();
          } else if (client?.healthy===false || isCdpUnavailable(error)) await closeDesktop();
          row.desktop_transition_guard.last_recheck_error=errorDetail(error);
          await save();
          signal.throwIfAborted();
        }
      }
      async function checkDesktopBeforeTransition({reconnect=true}={}) {
        if (!pendingDesktop) return;
        const { job, row }=pendingDesktop;
        if (row.error?.code==='DESKTOP_TARGET_CLOSED') return;
        const pendingAccepted=()=>pendingDesktopReplyRecovery(job,row) || pendingAcceptedDesktopSettlement(row) || pendingStartupStop(row);
        if (!pendingAccepted()) {
          await recheckDesktop(AbortSignal.any([signal,AbortSignal.timeout(reconnect?6000:4000)]),{reconnect});
          if (!pendingDesktop || !pendingAccepted()) return;
        }
        if (pendingDesktop.lateRecoveryAttempted || permanentDesktopError || lateRecoveryTimeoutMs<=0) return;
        pendingDesktop.lateRecoveryAttempted=true;
        const startedAt=Date.now();
        const checkingStop=pendingStartupStop(row);
        const budget=settlementBudget({startedAt,timeoutSeconds:job.timeout_s,idleMs:lateRecoveryTimeoutMs,
          maxMs:lateRecoveryMaxMs,checkingStop});
        log(checkingStop ? '['+job.case_id+'] 正在只读核对原请求取消、worker 退出与会话空闲状态' :
          '['+job.case_id+'] 已受理的原轮观测中断，正在核对原请求'+
          (approvalAssist && job.permission_mode==='full' ? '（允许核验并接管本题普通审批）' : '（只读）'));
        const lateGuard=row.desktop_transition_guard;
        lateGuard.late_started_at=startedAt;
        lateGuard.late_max_ms=budget.hardDeadline-startedAt;
        lateGuard.late_idle_ms=Math.min(lateRecoveryTimeoutMs,lateGuard.late_max_ms);
        lateGuard.late_extensions=0;
        lateGuard.late_deadline_at=budget.deadline;
        lateGuard.original_ended_at=row.ended_at;
        perfSampler?.setPhase?.('late-settlement',job.case_id);
        const recoveryController=new AbortController();
        const recovery=AbortSignal.any([signal, recoveryController.signal]);
        try {
          while (!recovery.aborted && Date.now()<budget.deadline) {
            const remaining=Math.max(1,budget.deadline-Date.now());
            const scopeMs=approvalAssist && job.permission_mode==='full' ? 15000 : 6000;
            await recheckDesktop(AbortSignal.any([recovery, AbortSignal.timeout(Math.min(scopeMs, remaining))]),{late:true});
            signal.throwIfAborted();
            if (!pendingDesktop || permanentDesktopError) break;
            const observedAt=Date.now();
            if (budget.observe(row.desktop_transition_guard?.last_progress,observedAt)) {
              lateGuard.late_extensions++;
              lateGuard.late_extended_at=observedAt;
              lateGuard.late_deadline_at=budget.deadline;
              if (lateGuard.late_extensions===1) log('['+job.case_id+'] 原轮仍有进展，已延长回查；总上限 '+lateGuard.late_max_ms/1000+'s');
            }
            const sleepMs=Math.min(lateRecoveryPollMs, Math.max(0,budget.deadline-Date.now()));
            if (sleepMs<=0) break;
            try { await sleep(sleepMs,undefined,{signal:recovery}); }
            catch (error) { signal.throwIfAborted(); if (!recoveryController.signal.aborted) throw error; }
          }
        } finally {
          recoveryController.abort();
          perfSampler?.setPhase?.('idle',null);
          row.desktop_transition_guard.late_ended_at=Date.now();
          row.desktop_transition_guard.late_exit=!pendingDesktop ? 'resolved' : signal.aborted ? 'cancelled' :
            permanentDesktopError ? 'connection-error' : Date.now()>=budget.hardDeadline ? 'max-time' : 'no-progress';
          await saveJson(job.result_path,row);
        }
      }
      state.status=mode==='probe'?'ready':'running';
      await persistReport();
      if(mode==='run') {
        const trackFailure=trackDesktopFailures();
        const periodicCleanupInterval = config.cleanWorkspaces === false ? 0 : (config.cleanWorkspaceEvery ?? 2);
        const desktopRows = [];
        let lastCleanupCount = 0;
        async function cleanupBeforeNextDesktop() {
          if (!periodicCleanupInterval || !client?.healthy || permanentDesktopError || pendingDesktop ||
              state.desktopTransitionGuard || state.desktopCircuit || state.flowErrorStop) return;
          // A late readback can settle the previous row between iterations.
          const completed = desktopRows.filter(row => row.status === 'completed');
          if (completed.length - lastCleanupCount < periodicCleanupInterval) return;
          signal.throwIfAborted();
          const details = {completedDesktopCount:completed.length, interval:periodicCleanupInterval};
          let entry;
          try {
            entry = await cleanPeriodicWorkspaces({client, signal, log, runDir, rows:completed, verifyRuntime, ...details});
          } catch (error) {
            signal.throwIfAborted();
            if (error.code !== 'DESKTOP_TARGET_CHANGED') throw error;
            permanentDesktopError = Object.assign(error, {blocked:true});
            await closeDesktop();
            entry = {...details, at:Date.now(), action:'target-changed', error:errorDetail(error)};
            log('清理期间桌面登录身份或服务变化，停止使用原连接。');
          }
          lastCleanupCount = completed.length;
          (state.workspaceCleanupHistory ??= []).push(entry);
          await persistReport();
        }
        for(const [i,job] of jobs.entries()) {
          signal.throwIfAborted();
          const row=rows[i];
          if (state.desktopTransitionGuard && (maxFlowErrors !== undefined || (!job.blockedReason && usesDesktop(job)))) {
            await checkDesktopBeforeTransition();
          }
          if (maxFlowErrors !== undefined) {
            const errors=rows.slice(0,i).filter(item=>flowErrorStatuses.has(item.status));
            if (errors.length>=maxFlowErrors) {
              const message='已达到流程错误上限 '+maxFlowErrors+'，后续用例停止启动';
              const cancellable = rows.slice(i).filter(next => !next.blockedReason);
              state.flowErrorStop={limit:maxFlowErrors,errors:errors.map(item=>({caseId:item.case_id,status:item.status})),
                cancelledBeforeStart:cancellable.length};
              for (const [index,next] of rows.slice(i).entries()) {
                if (next.blockedReason) continue;
                next.status='cancelled';
                next.reason=message;
                await grade(jobs[i+index],next);
                await saveJson(jobs[i+index].result_path,next);
              }
              log(message);
              break;
            }
          }
          if (job.blockedReason) { log('['+job.case_id+'] 受阻：'+job.blockedReason); continue; }
          if (state.desktopCircuit && usesDesktop(job)) {
            row.status='cancelled';
            row.reason='连续两次桌面连接未就绪，本题未启动。请恢复客户端连接后单独复测。';
            row.error={code:'DESKTOP_CIRCUIT_OPEN',message:row.reason};
            state.desktopCircuit.cancelledBeforeStart++;
            await grade(job,row);
            await saveJson(job.result_path,row);
            continue;
          }
          if (state.desktopTransitionGuard && usesDesktop(job)) {
            const {blockingCaseId,reason}=state.desktopTransitionGuard;
            row.status='blocked';
            row.desktop_transition_guard={status:'blocked',blockingCaseId,reason};
            row.error=state.error;
            row.blockedReason=row.reason=state.error.message;
            await grade(job,row);
            await saveJson(job.result_path,row);
            await persistReport();
            log('['+job.case_id+'] 受阻：'+row.reason);
            continue;
          }
          // Only a runnable desktop case may trigger cleanup, after all stop/transition gates.
          if (usesDesktop(job)) {
            await cleanupBeforeNextDesktop();
            signal.throwIfAborted();
            desktopRows.push(row);
          }
          row.status='running'; row.started_at=Date.now();
          try { await perfSampler?.enterCase(job.case_id, 'running'); } catch { /* isolated */ }
          if (usesDesktop(job) && typeof collector.snapshotHealth === 'function') {
            const snap = collector.snapshotHealth();
            if (snap.totalRequests > 0 || snap.openWorkspaceSSE > 0) row.env_load_at_start = snap;
          }
          collector.setCase(job.case_id);
          const save=async () => {
            enrichTurns(job,row);
            collector.noteRow(job.case_id,row);
            await saveJson(job.result_path,row);
          };
          await save();
          await persistReport();
          log('['+job.case_id+'] '+job.title);
          const deadline=caseDeadline(job,row,config.questionTimeoutSeconds??60);
          const timeout=deadline.signal;
          const scope=AbortSignal.any([signal,timeout]);
          try {
            if (job.special_driver) {
              await runSpecialCase(job,row,{signal:scope,save,config:{...config,runDir},product:state.product,
                perfSampler,
                getDesktop:()=>getDesktop(scope)});
            } else {
              const desktop=await getDesktop(scope);
              try {
                await desktop.run(job,row,{signal:scope,save,beforeFirstSubmission:kernel?.begin});
              } finally {kernel?.end?.();}
            }
            if (scope.aborted && desktopFlowConfirmed(job,row)) signal.throwIfAborted();
            else scope.throwIfAborted();
            if (row.status==='running') row.status='completed';
          } catch (error) {
            if (error.code === 'DESKTOP_TARGET_CHANGED') {
              permanentDesktopError = Object.assign(error, {blocked:true});
              await closeDesktop();
            } else if (client?.healthy === false || isCdpUnavailable(error)) {
              // A case that already submitted may still be running. Reconnect only for the next case.
              await closeDesktop();
            }
            row.status=signal.aborted?'cancelled':timeout.aborted?'timeout':
              error.status==='precondition-unmet'?'precondition-unmet':
                error.blocked||error.status==='blocked'?'blocked':error.name==='TimeoutError'?'timeout':'failed';
            row.error=errorDetail(error);
            if (timeout.aborted && !signal.aborted) {
              const lastStage=(row.desktop_stages ?? []).at(-1);
              if (lastStage && (lastStage.status==='cancelled' || lastStage.status==='running')) lastStage.status='timeout';
              if (row.approval_grace || row.question_grace || error.name==='AbortError' || /The operation was aborted/i.test(row.error.message ?? '')) {
                const activeStage = (row.desktop_stages ?? []).findLast?.(s => s.status === 'timeout' || s.status === 'running')?.name;
                const waitingQuestion = Boolean(row.turns.at(-1)?.pending_question);
                row.error.message = '用例达到 ' + (job.timeout_s+(row.approval_grace?.seconds??row.question_grace?.seconds??0)) + 's 时限超时' +
                  (activeStage ? '（阶段：' + activeStage + '）' : '') +
                  (waitingQuestion ? '（等待追问输入）' : '');
              }
            }
            row.reason=row.error.message;
            const turn=row.turns.at(-1);
            if(turn?.status==='running'){turn.status=row.status;turn.ended_at=Date.now();turn.reason=row.reason;}
          } finally {
            deadline.dispose?.();
            try { await perfSampler?.leaveCase(job.case_id); } catch { /* isolated */ }
            const pendingReply=pendingDesktopReplyRecovery(job,row);
            const guard=row.desktop_transition_guard ?? (usesDesktop(job) ? desktopTransitionGuard(row.turns,row) : null)
              ?? (pendingReply ? {status:'unresolved',reason:'DESKTOP_REPLY_READBACK_UNCONFIRMED',
                turnIndex:pendingReply.turn.index} : null);
            if (guard?.status==='unresolved') {
              row.desktop_transition_guard=guard;
              pendingDesktop={job,row,save};
              state.desktopTransitionGuard={status:'unresolved',blockingCaseId:job.case_id,
                reason:guard.reason};
              state.error={
                type:'Error',
                code:'DESKTOP_PRIOR_SUBMISSION_UNRESOLVED',
                message:'用例 '+job.case_id+(pendingStartupStop(row) ? ' 已受理，停止后尚未确认原轮取消及会话空闲' :
                  guard.reason==='ENGINE_TERMINAL_UNCONFIRMED' ? ' 已受理，尚未确认引擎终态' : ' 的桌面提交状态尚未确认')+
                  '，已暂停依赖该桌面会话的后续用例。',
              };
            }
            row.ended_at=Date.now();
            if (usesDesktop(job)) {
              const stop=trackFailure(row);
              if (stop) {
                state.desktopCircuit=stop;
                log('连续两次桌面连接异常（'+stop.caseIds.join('、')+'），停止后续桌面用例，保留独立专项。');
              }
            }
            await grade(job,row);
            await save();
            collector.setCase(null);
            await persistReport();
          }
          log('['+job.case_id+'] '+row.status+' / '+row.grading.business+' / '+row.grading.evidence);
        }
        signal.throwIfAborted();
        if (pendingDesktop && (pendingDesktopReplyRecovery(pendingDesktop.job, pendingDesktop.row) ||
            pendingAcceptedDesktopSettlement(pendingDesktop.row) || pendingStartupStop(pendingDesktop.row))) {
          await checkDesktopBeforeTransition();
        }
        state.status=state.flowErrorStop || state.desktopCircuit ? 'stopped' :
          state.desktopTransitionGuard || rows.every(r=>['blocked','precondition-unmet'].includes(r.status))
            ? 'blocked' : 'completed';
        if (state.status==='blocked' && !state.desktopTransitionGuard && (permanentDesktopError || lastConnectError)) {
          state.error=errorDetail(permanentDesktopError ?? lastConnectError);
        }
      }
    }
  } catch (error) {
    state.status=signal.aborted?'cancelled':'blocked';
    state.error=errorDetail(error);
    if (error.targetInfo) state.target=error.targetInfo;
    log(state.error.message);
    for(const [i,row] of rows.entries()){
      if(!['planned','queued','running'].includes(row.status))continue;
      row.status=state.status;row.error=state.error;row.reason=row.error.message;
      await grade(jobs[i],row);
      await saveJson(jobs[i].result_path,row);
    }
  } finally {
    // Freeze business end time BEFORE cooldown so cooldown wait never inflates business duration,
    // while keeping desktop CDP connection and lock alive during cooldown observation.
    state.ended_at = Date.now();
    const kernelSummary=kernel?.finish?.().then(summary=>collectKernelFiles(summary,runDir))
      .catch(()=>({status:'capture-error'}));
    // Stop sampling at the business boundary. Scanning SDK logs must not delay batch-end or cooldown.
    const workerSummary=workerObserver && finishWorkerPerf({observer:workerObserver,product:state.product,
      accountId:workerObserver.accountId,runDir,rows,since:workerSince,until:state.ended_at})
      .catch(()=>({status:'capture-error'}));
    if (perfSampler?.enabled) {
      try {
        if (!signal.aborted && (config.perfCooldownSeconds?.length ?? 0) > 0) {
          await perfSampler.runCooldown(config.perfCooldownSeconds, signal);
        }
        const perfSummary = await perfSampler.finalize();
        perfSummary.stageAlignment = alignResourceSamplesToCases(perfSampler.getSamples(), rows, {
          intervalMs: config.perfIntervalMs ?? 5000,
          isolatedCaseIds: new Set(jobs.filter(job=>!usesDesktop(job)).map(job=>job.case_id)),
        });
        state.performance = perfSummary;
      } catch (error) {
        state.performance = { status: 'failed', samples: 0, skipped: 0, errors: 1, coverage: 0, error: cleanText(error?.message || String(error)) };
      }
    }
    if (workerSummary) state.workerPerf=await workerSummary;
    if (kernelSummary) state.workerKernel=await kernelSummary;
    const observationEnd=Date.now();
    captureGap ||= client?.healthy !== true;
    if (finishCleanupTrace) {
      try {
        cleanupTrace=await finishCleanupTrace(runDir);
        state.cleanupNetlog=cleanupTrace.meta;
      } catch {state.cleanupNetlog={status:'incomplete'};}
    }
    await closeDesktop();
    await webFixtures?.close?.();
    let timeline,serverEvents;
    try {
      if (collector) {
        state.capture=await collector.close();
        const serverLog=config.networkServerLog??(config.captureFirstSend!==false?await existingTiming(state.product?.desktopRuntime):undefined);
        const timing=await networkReport(runDir,state.capture.networkTimeline,{serverLog,
          onRecords:(events,server)=>{timeline=events;serverEvents=server}});
        if(timing)state.networkAnalysis=timing;
        if (state.workspaceCleanupHistory?.length) {
          const s=state.capture.networkTimeline;
          try {
            auditCleanupStreams(state.workspaceCleanupHistory,timeline,cleanupTrace,observationEnd,
              captureGap || !!(s?.dropped || s?.evicted || s?.observerErrors || s?.writeErrors || state.capture.observerErrors));
          } catch { state.cleanupSseError='无法核验 SSE 释放，请检查网络时间线。'; }
        }
        if (state.capture.writeErrors || state.capture.observerErrors) {
          state.captureError={message:'采集异常：写入错误 '+state.capture.writeErrors+' 次，事件解析错误 '+state.capture.observerErrors+' 次。'};
        }
        for (const [index, job] of jobs.entries()) {
          const row = rows[index];
          const lateReceipts=reconcileCapturedPromptReceipts(row);
          const traces=collector.reconcileDesktopTraces(job,row);
          if (!lateReceipts && !traces) continue;
          if (job.case_id==='FLOW-SESSION-E2E') {
            await (await import('./full-chain.mjs')).updateDesktopEvidenceChecks(job,row);
          }
          await grade(job,row);
          await saveJson(job.result_path,row);
          log('['+job.case_id+'] 原轮回执与后台链路核对后证据 '+row.grading.evidence);
        }
      }
    } catch(error) {state.captureError=errorDetail(error);}
    if(mode==='run' && config.captureFirstSend!==false && rows.some(r=>r.first_send_probe)){
      try{
        const samples=await desktopEvidence(rows,timeline,serverEvents);
        const startup=await startupEvidence(state.product?.desktopRuntime);
        state.diagnostics={groups:[summarizeSends(samples)],samples,startup};
        for(const [i,row] of rows.entries())if(row.first_send)await saveJson(jobs[i].result_path,row);
      }catch{state.diagnosticWarning='首发采集未能完整结算，原始业务记录保留。'}
    }
    if(mode==='run'&&rows.some(r=>r.turns?.some(t=>t.desktop_submit_state&&t.steps?.length))){
      // Optional, after the business clock and desktop observations have stopped.
      try {
        state.modelStreams=await collectModelStreams(rows,sdkRoot,workerSince,AbortSignal.any([signal,AbortSignal.timeout(15000)]));
      } catch { state.modelStreams={status:'capture-error',samples:[]}; }
    }
    if (state.workerKernel?.capture?.some(v=>v.file)) {
      try {
        const summary=await decodeKernel(runDir,state.workerKernel);
        state.workerKernel.analysis={status:summary.status,workers:summary.workers.map(w=>({
          pid:w.pid,caseId:w.caseId,status:w.status,firstLogMs:w.firstLogMs,stat:w.stat,
          sections:w.sections?.slice(0,1).map(s=>({schedule:s.schedule,main:{samples:s.main?.samples,withStack:s.main?.withStack},io:s.io}))
        }))};
      } catch {
        state.workerKernel.analysis={status:'analysis-unavailable'};
        log('内核跟踪尚未解码。请检查 .NET SDK 和 TraceEvent 依赖，原始 ETL 可离线复查。');
      }
    }
    try { await release?.(); } finally {
      finalReport = await persistReport();
      if (mode === 'run') await appendPerfHistory(config.outputDir, finalReport);
    }
  }
  log('报告 '+path.join(runDir,'报告.md'));
  const {validation,comparison} = finalReport;
  const standalone = config.validationPlan ? new Set(config.validationPlan.standaloneCaseIds ?? []) : null;
  const casesToGate = standalone ? rows.filter(row=>standalone.has(row.case_id)) : rows;
  const workflowCompleted=state.status==='completed' && rows.every(row=>row.status==='completed');
  const strictlyAccepted=(!validation || validation.scopeStatus==='passed') && casesToGate.every(passesStrictCase);
  const accepted=(state.status==='ready' || state.status==='planned' ||
    (workflowCompleted && (!strict || strictlyAccepted))) &&
    (!strict || !state.captureError) && (!comparison || comparison.comparable);
  return {dir:runDir,state,rows,validation,comparison,
    exitCode:accepted ? 0 : 2};
}
