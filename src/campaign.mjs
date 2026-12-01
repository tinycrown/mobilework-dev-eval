import path from 'node:path';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { prepareCases, gradeCase } from './cases.mjs';
import { createCollector } from './collector.mjs';
import { inspectProduct, catalogHash, compareBuild } from './product.mjs';
import { lockClient } from './lock.mjs';
import { errorDetail, saveJson } from './storage.mjs';
import { writeReport } from './report.mjs';

function initialRow(job) {
  return { case_id:job.case_id, title:job.title, run_id:job.run_id, status:job.blockedReason ? 'blocked' : 'planned',
    blockedReason:job.blockedReason ?? null, scenario:job.scenario_id, permission_mode:job.permission_mode,
    workspace:job.workspace, output_dir:job.output_dir, prompts:job.prompts, turns:[] };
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

export async function runCampaign(config, {mode='run', signal=new AbortController().signal, log=console.log, connect}={}) {
  await mkdir(config.outputDir,{recursive:true});
  const stamp = new Date().toISOString().replace(/[:.]/g,'-');
  const runDir = await mkdtemp(path.join(config.outputDir,stamp+'-'));
  log('本次记录 ' + runDir);
  const state = { runId:path.basename(runDir), mode, status:'checking', started_at:Date.now(), endpoint:config.cdpUrl,
    dataset:config.datasetRoot, selected:config.caseIds, output:runDir };
  const rows = [];
  let jobs = [], client, collector, release;
  await writeReport(runDir,state,rows);
  try {
    state.product = await inspectProduct(config);
    if (mode !== 'probe') {
      state.dataset_sha256 = await catalogHash(config.datasetRoot);
      jobs = await prepareCases(config,runDir);
      for (const job of jobs) {
        const row = initialRow(job);
        rows.push(row);
        if (row.blockedReason) await grade(job,row);
        await saveJson(job.result_path,row);
      }
      await writeReport(runDir,state,rows);
    }
    if (mode === 'plan') state.status='planned';
    else if (mode==='run' && rows.length && rows.every(row=>row.blockedReason)) {
      state.status='blocked';
      state.error={message:'所选用例均缺少专项驱动，详见逐题记录。'};
    } else {
      release = await lockClient(config.cdpUrl);
      const logFiles=[...new Set([...state.product.traceFiles,...config.logFiles])];
      collector=createCollector(runDir,{logFiles});
      const connectDev=connect ?? (await import('./dev-client.mjs')).connectDev;
      log('正在连接现有 dev 客户端 ' + config.cdpUrl);
      client=await connectDev({...config,runDir}, {signal,onEvent:(method,params)=>collector.onEvent(method,params)});
      state.target=client.targetInfo;
      state.buildVerification=compareBuild(state.product,state.target?.build);
      if (Object.values(state.buildVerification).includes(false)) throw Error('当前 dev 窗口报告的版本或提交与 clientRoot 不一致');
      state.status=mode==='probe'?'ready':'running';
      await writeReport(runDir,state,rows);
      if(mode==='run') {
        for(const [i,job] of jobs.entries()) {
          signal.throwIfAborted();
          const row=rows[i];
          if (job.blockedReason) { log('['+job.case_id+'] 受阻：'+job.blockedReason); continue; }
          row.status='running'; row.started_at=Date.now();
          collector.setCase(job.case_id);
          const save=async () => {
            enrichTurns(job,row);
            collector.noteRow(job.case_id,row);
            await saveJson(job.result_path,row);
          };
          await save();
          await writeReport(runDir,state,rows);
          log('['+job.case_id+'] '+job.title);
          const timeout = AbortSignal.timeout(Math.ceil(job.timeout_s*1000));
          const scope=AbortSignal.any([signal,timeout]);
          try {
            await client.run(job,row,{signal:scope,save});
            scope.throwIfAborted();
            row.status='completed';
          } catch (error) {
            row.status=signal.aborted?'cancelled':timeout.aborted || error.name==='TimeoutError'?'timeout':error.blocked?'blocked':'failed';
            row.error=errorDetail(error);row.reason=row.error.message;
            const turn=row.turns.at(-1);
            if(turn?.status==='running'){turn.status=row.status;turn.ended_at=Date.now();turn.reason=row.reason;}
          } finally {
            row.ended_at=Date.now();
            await grade(job,row);
            await save();
            collector.setCase(null);
            await writeReport(runDir,state,rows);
          }
          log('['+job.case_id+'] '+row.status+' / '+row.grading.business+' / '+row.grading.evidence);
        }
        signal.throwIfAborted();
        state.status='completed';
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
    try { await client?.close(); } catch(error) {state.disconnectError=errorDetail(error);}
    try {
      if (collector) {
        state.capture=await collector.close();
        if (state.capture.writeErrors || state.capture.observerErrors) {
          state.captureError={message:'采集异常：写入错误 '+state.capture.writeErrors+' 次，事件解析错误 '+state.capture.observerErrors+' 次。'};
        }
      }
    } catch(error) {state.captureError=errorDetail(error);}
    try { await release?.(); } finally {
      state.ended_at=Date.now();
      await writeReport(runDir,state,rows);
    }
  }
  log('报告 '+path.join(runDir,'报告.md'));
  const accepted=state.status==='ready' || state.status==='planned' || (state.status==='completed' &&
    rows.every(r=>r.status==='completed' && r.grading?.business==='passed' && r.grading?.evidence==='complete'));
  return {dir:runDir,state,rows,exitCode:accepted && !state.captureError ? 0 : 2};
}
