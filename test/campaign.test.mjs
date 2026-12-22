import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { appendFile, mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {runCampaign} from './fixture-campaign.mjs';
import {lockClient} from '../src/lock.mjs';

async function fixture(t,caseIds=['SES-02']) {
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-eval-campaign-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const datasetRoot=path.join(root,'selected');
  await mkdir(datasetRoot);
  const records=caseIds.map(case_id=>JSON.stringify({case_id,group:'mobilework-basic-15',
    title:'续问',source:'mobilework-v1.1',driver:'conversation',
    input:{prompt:'测试柜编号是什么？只回编号。',files:[]},expected:{oracle:{answer:'BOX-281'}},trace:{join_keys:['operationId']}}));
  await writeFile(path.join(datasetRoot,'catalog.jsonl'),records.join('\n')+'\n');
  return {clientRoot:root,datasetRoot,outputDir:path.join(root,'evidence'),caseIds,cdpUrl:'http://127.0.0.1:39427',
    logFiles:[],connectTimeoutMs:3000,loginTimeoutMs:3000};
}

test('two identical pre-submit renderer failures stop subsequent desktop cases without resubmission',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01','FIL-01']);
  // Independent proxy checks must still run, even when no renderer jobs remain.
  const unified=path.join(cfg.clientRoot,'evals','unified');
  await mkdir(unified,{recursive:true});
  await writeFile(path.join(unified,'engine-connection.mjs'),'export {};');
  cfg.caseIds.push('MOD-07');
  await appendFile(path.join(cfg.datasetRoot,'catalog.jsonl'),JSON.stringify({
    case_id:'MOD-07',title:'proxy',driver:'scenario',source:'mobilework-v1.1',input:{prompt:'test',files:[]}
  })+'\n');
  let attempts=0;
  const result=await runCampaign(cfg,{log:()=>{},connect:async()=>({
    run:async(job,row)=>{
      attempts++;
      row.renderer_workspace={connected:false,tokenPresent:false,sameOrigin:false,loading:true};
      throw Object.assign(Error('无法连接工作区'),{code:'DESKTOP_WORKSPACE_ROUTE_UNREADY',blocked:true});
    },close:async()=>{}
  })});
  assert.equal(attempts,2);
  assert.deepEqual(result.rows.map(r=>r.status),['blocked','blocked','cancelled','blocked']);
  assert.equal(result.rows[3].error.code,'MODEL_PROXY_RUNTIME_UNBOUND');
  assert.equal(result.state.preflightWarnings[0].code,'MODEL_PROXY_PREFLIGHT_MISSING');
  assert.equal(result.rows[2].error.code,'DESKTOP_CIRCUIT_OPEN');
  assert.equal(result.state.desktopCircuit.cancelledBeforeStart,1);
  assert.equal(result.state.status,'stopped');
  assert.equal(result.exitCode,2);
});

test('connection failure saves a per-case diagnostic and releases the desktop for a later run',async t=>{
  const cfg=await fixture(t);
  const failures=[];
  for(let i=0;i<2;i++){
    const result=await runCampaign(cfg,{log:()=>{},connect:async()=>{throw Error('模拟无客户端');}});
    assert.equal(result.exitCode,2); assert.equal(result.rows[0].status,'blocked');
    assert.equal(result.rows[0].turns.length,0);
    const summary=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
    const detail=JSON.parse(await readFile(path.join(result.dir,summary.cases[0].result),'utf8'));
    assert.equal(detail.error.message,'模拟无客户端');assert.ok(summary.ended_at);
    assert.ok((await readFile(path.join(result.dir,'报告.md'),'utf8')).includes('模拟无客户端'));
    failures.push(result.dir);
  }
  assert.notEqual(...failures);
});

test('distinguishes a blocked CDP timeout before submission from a timeout during a run',async t=>{
  const cfg=await fixture(t);
  for (const [blocked,status] of [[true,'blocked'],[false,'timeout']]) {
    const result=await runCampaign(cfg,{log:()=>{},connect:async()=>({
      run:async()=>{throw Object.assign(new Error('CDP read expired'),{name:'TimeoutError',code:'CDP_TIMEOUT',blocked});},
      close:async()=>{}
    })});
    assert.equal(result.rows[0].status,status);
    assert.equal(result.rows[0].grading.business,'unverified');
    assert.equal(result.exitCode,2);
  }
});

test('a transient initial connection error blocks one case and keeps the batch lock through the next attempt',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01','FIL-01']);
  const cases=[];
  let attempts=0, closes=0;
  const result=await runCampaign(cfg,{log:()=>{},connect:async()=>{
    await assert.rejects(lockClient(cfg.cdpUrl),/正在使用/);
    attempts++;
    if (attempts===1) throw Object.assign(Error('连接暂时超时'),{code:'CDP_CONNECT_TIMEOUT'});
    return {
      run:async job=>{cases.push(job.case_id);},
      close:async()=>{closes++;},
    };
  }});
  assert.equal(attempts,2);
  assert.equal(closes,1);
  assert.deepEqual(cases,['SES-01','FIL-01']);
  assert.deepEqual(result.rows.map(row=>row.status),['blocked','completed','completed']);
  assert.equal(result.exitCode,2);
  assert.equal(result.rows[0].error.code,'CDP_CONNECT_TIMEOUT');
  assert.equal(result.rows[0].turns.length,0);
  assert.equal(result.state.error,undefined);
  const release=await lockClient(cfg.cdpUrl);
  await release();
});

test('flow error limit stops before the next case and ignores verification-only issues',async t=>{
  const config=await fixture(t,['SES-02','SES-01','FIL-01','FIL-02']);
  const attempted=[];
  const result=await runCampaign(config,{maxFlowErrors:2,log:()=>{},connect:async()=>({
    run:async job=>{
      attempted.push(job.case_id);
      if(job.case_id==='SES-01')throw Error('发送失败');
      if(job.case_id==='FIL-01')throw Object.assign(Error('终态超时'),{name:'TimeoutError'});
    },
  })});
  assert.deepEqual(attempted,['SES-02','SES-01','FIL-01']);
  assert.deepEqual(result.rows.map(row=>row.status),['completed','failed','timeout','cancelled']);
  assert.equal(result.rows[0].grading.business,'unverified');
  assert.equal(result.rows[3].started_at,undefined);
  assert.equal(result.state.status,'stopped');
  assert.deepEqual(result.state.flowErrorStop.errors,[{caseId:'SES-01',status:'failed'},{caseId:'FIL-01',status:'timeout'}]);
  assert.equal(result.exitCode,2);
});

test('transport loss after observed engine termination can reconnect the next case',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01','FIL-01']);
  const connectionBinding=['target','origin','server','fixture-account','fixture-login',1];
  const trace=[];
  const receipt='op_'+'a'.repeat(64);
  let attempts=0;
  const result=await runCampaign(cfg,{log:()=>{},connect:async()=>{
    const connection=++attempts;
    trace.push('connect '+connection);
    return {
      targetInfo:{build:{productVersion:'fixture'}},
      connectionBinding:[...connectionBinding],
      run:async (job,row,{save})=>{
        trace.push(job.case_id);
        if (job.case_id!=='SES-02') return;
        row.turns.push({
          submitted_at:Date.now(),status:'running',operationId:receipt,operation_id_source:'response_header',
          sessionId:'ses_fixture',messageID:'msg_fixture',submission_http_status:204,
          engine_terminal_observed_at:Date.now(),
        });
        await save();
        throw Object.assign(Error('拨测连接断开'),{code:'CDP_CONNECTION_LOST'});
      },
      close:async()=>{trace.push('close '+connection);},
    };
  }});
  assert.deepEqual(trace,['connect 1','SES-02','close 1','connect 2','SES-01','FIL-01','close 2']);
  const original=result.rows[0];
  assert.equal(original.turns.length,1);
  assert.equal(original.turns[0].operationId,receipt);
  assert.equal(original.turns[0].submission_http_status,204);
  assert.ok(original.turns[0].engine_terminal_observed_at);
  assert.equal(result.state.desktopTransitionGuard,undefined);
  assert.equal(original.turns[0].status,'failed');
  const report=await readFile(path.join(result.dir,'run.json'),'utf8');
  assert.doesNotMatch(report,/fixture-account|fixture-login/);
});

test('an unresolved desktop submission blocks only desktop cases and preserves the original outcome',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01','FIL-01']);
  cfg.caseIds.splice(1,0,'MOD-FILE-CONTRACT');
  const observed=[];
  const receipt='op_'+'a'.repeat(64);
  const reason='engine-terminal-unverified';
  const result=await runCampaign(cfg,{log:()=>{},connect:async()=>{
    const initial=!observed.includes('connect');
    observed.push(initial?'connect':'reattach');
    return {
      connectionBinding:['target','origin','server','fixture-account','fixture-login',1],
      reconcileTransition:async()=>false,
      run:async (job,row)=>{
        observed.push(job.case_id);
        row.turns.push({submitted_at:Date.now(),status:'running',operationId:receipt,
          operation_id_source:'response_header',sessionId:'ses_fixture',messageID:'msg_fixture',
          submission_http_status:204});
        row.desktop_transition_guard={status:'unresolved',reason};
        throw Object.assign(Error('桌面状态观察超时'),{name:'TimeoutError',code:'CDP_TIMEOUT'});
      },
      close:async()=>{observed.push('close');},
    };
  }});

  assert.deepEqual(observed,['connect','SES-02','close','reattach','close']);
  assert.equal(result.exitCode,2);
  assert.equal(result.state.status,'blocked');
  assert.deepEqual(result.state.desktopTransitionGuard,{status:'unresolved',blockingCaseId:'SES-02',reason});
  assert.equal(result.rows[0].status,'timeout');
  assert.ok(result.rows[1].started_at,'independent module contract must reach its own driver');
  assert.equal(result.rows[1].desktop_transition_guard,undefined);
  assert.deepEqual(result.rows.slice(2).map(row=>row.status),['blocked','blocked']);
  assert.equal(result.rows[0].error.code,'CDP_TIMEOUT');
  assert.equal(result.rows[0].turns[0].operationId,receipt);
  assert.equal(result.rows[0].turns[0].submission_http_status,204);

  const summary=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
  assert.deepEqual(summary.desktopTransitionGuard,result.state.desktopTransitionGuard);
  const report=await readFile(path.join(result.dir,'报告.md'),'utf8');
  assert.match(report,/SES-02.*桌面提交状态尚未确认/);
  for (const row of summary.cases.slice(2)) {
    const detail=JSON.parse(await readFile(path.join(result.dir,row.result),'utf8'));
    assert.equal(row.status,'blocked');
    assert.equal(detail.started_at,undefined);
    assert.deepEqual(detail.turns,[]);
    assert.deepEqual(detail.desktop_transition_guard,{status:'blocked',blockingCaseId:'SES-02',reason});
    assert.equal(detail.error.code,'DESKTOP_PRIOR_SUBMISSION_UNRESOLVED');
    assert.match(row.reason,/SES-02/);
  }
});

test('a confirmed late receipt is persisted against the original case before the next desktop case starts',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01']);
  const trace=[];
  const operationId='op_'+'c'.repeat(64);
  const result=await runCampaign(cfg,{log:()=>{},connect:async()=>({
    close(){},
    async reconcileTransition(job,row,{save}) {
      trace.push('confirmed '+job.case_id);
      Object.assign(row.turns[0],{submission_http_status:204,operationId,operation_id_source:'response_header',
        desktop_submit_state:'settled',submission_late_receipt_at:Date.now()});
      await save();
      return true;
    },
    async run(job,row) {
      trace.push(job.case_id);
      if (job.case_id!=='SES-02') return;
      row.turns.push({index:1,status:'running',sessionId:'ses_original',messageID:'msg_original',
        submitted_at:Date.now(),desktop_submit_state:'attempted'});
      throw Object.assign(Error('等待原轮超时'),{name:'TimeoutError'});
    },
  })});
  assert.deepEqual(trace,['SES-02','confirmed SES-02','SES-01']);
  assert.equal(result.state.desktopTransitionGuard,undefined);
  assert.equal(result.rows[0].status,'timeout');
  assert.equal(result.rows[0].desktop_transition_guard.status,'resolved');
  assert.equal(result.rows[0].turns[0].operationId,operationId);
  assert.deepEqual(result.rows[1].turns,[]);
  const original=JSON.parse(await readFile(path.join(result.dir,'cases','SES-02','result.json'),'utf8'));
  assert.equal(original.turns[0].operationId,operationId);
});

function timeOutAcceptedFinalTurn(job,row) {
  const workspaceId='ws_original',sessionId='ses_original';
  row.workspaceId=workspaceId;
  row.turns=job.prompts.map((prompt,i)=>{
    const submitted_at=Date.now()-100+i;
    const final=i===job.prompts.length-1;
    return {index:i+1,prompt,sessionId,messageID:'msg_original_'+i,submitted_at,started_at:submitted_at-2,
      status:final?'running':'completed',desktop_submit_state:final?'attempted':'settled',
      desktop_user_message_observed_at:submitted_at+5,engine_terminal_observed_at:submitted_at+10,
      desktop_reply_readback:final?{status:'timeout',ended_at:Date.now()}:{status:'confirmed',ended_at:submitted_at+20},
      ...(!final?{ended_at:submitted_at+20}:{}),
      submission_http_status:204,submission_correlation:'http+dom',submit_request_id:'request-'+i};
  });
  row.workspace_network=row.turns.map(turn=>({
    workspaceId,sessionId,messageID:turn.messageID,request_id:turn.submit_request_id,method:'POST',http_status:204,
    path:'/workspace/'+workspaceId+'/mobilecoder/session/'+sessionId+'/prompt_async',
    started_at:turn.submitted_at+1,response_at:turn.submitted_at+3,
  }));
  throw Object.assign(Error('等待原助手正文超时'),{name:'TimeoutError',code:'DESKTOP_REPLY_READBACK_TIMEOUT'});
}

test('an exactly accepted final turn can settle late before the next desktop case',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01']);
  const trace=[];
  let checks=0;
  const result=await runCampaign(cfg,{log:()=>{},lateRecoveryTimeoutMs:1000,lateRecoveryPollMs:1,connect:async()=>({
    close(){},
    async reconcileTransition(job,row,{signal,save}) {
      assert.equal(signal.aborted,false);
      assert.equal(row.desktop_transition_guard.reason,'DESKTOP_REPLY_READBACK_UNCONFIRMED');
      trace.push('check '+job.case_id);
      if (++checks<3) return false;
      const turn=row.turns.at(-1);
      const confirmed_at=Date.now();
      Object.assign(turn,{status:'completed',desktop_submit_state:'settled',text:'BOX-281',visible_text:'BOX-281',
        ended_at:confirmed_at,desktop_reply_readback:{status:'confirmed',ended_at:confirmed_at}});
      row.flow_recovery={status:'completed',turnIndex:turn.index,confirmed_at};
      await save();
      return true;
    },
    async run(job,row) {
      trace.push(job.case_id);
      if (job.case_id==='SES-02') timeOutAcceptedFinalTurn(job,row);
    },
  })});
  assert.deepEqual(trace,['SES-02','check SES-02','check SES-02','check SES-02','SES-01']);
  assert.equal(result.exitCode,0);
  assert.equal(result.state.desktopTransitionGuard,undefined);
  const original=JSON.parse(await readFile(path.join(result.dir,'cases','SES-02','result.json'),'utf8'));
  assert.equal(original.status,'completed');
  assert.equal(original.desktop_transition_guard.status,'resolved');
  assert.equal(original.grading.business,'passed');
  assert.equal(original.error,undefined);
  assert.equal(original.reason,undefined);
  assert.equal(original.flow_recovery.original_case.status,'timeout');
  assert.equal(original.flow_recovery.original_case.error.code,'DESKTOP_REPLY_READBACK_TIMEOUT');
  assert.equal(original.ended_at,original.flow_recovery.confirmed_at);
  assert.ok(original.ended_at>=original.flow_recovery.original_case.ended_at);
});

test('a pre-dispatch stop waits for consecutive checks, releases the next case and keeps the timeout',async t=>{
  const cfg=await fixture(t,['INT-04','SES-01']);
  const trace=[];
  let checks=0;
  const result=await runCampaign(cfg,{log:()=>{},lateRecoveryTimeoutMs:1000,lateRecoveryPollMs:1,connect:async()=>({
    close(){},
    async reconcileTransition(job,row,{late}){
      assert.ok(late);
      trace.push('check '+job.case_id);
      if (++checks<2) return false;
      row.turns[0].desktop_submit_state='settled';
      return true;
    },
    async run(job,row){
      trace.push(job.case_id);
      if (job.case_id!=='INT-04') return;
      row.workspaceId='ws_original';
      row.turns=[{index:1,status:'timeout',submitted_at:Date.now()-100,sessionId:'ses_a',messageID:'msg_a',
        desktop_submit_state:'attempted',submission_correlation:'http+dom',submission_http_status:204,
        stop_requested:true,stop_attempted_at:Date.now()-10,ended_at:Date.now()}];
      throw Object.assign(Error('等待 A 引擎记录该轮用户消息超时'),{name:'TimeoutError'});
    },
  })});
  assert.deepEqual(trace,['INT-04','check INT-04','check INT-04','SES-01']);
  assert.equal(result.rows[0].status,'timeout');
  assert.equal(result.rows[0].desktop_transition_guard.status,'resolved');
  assert.equal(result.state.desktopTransitionGuard,undefined);
});

test('a stopped original transcript releases the next case while missing desktop prose stays unverified',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01']);
  const trace=[];
  const result=await runCampaign(cfg,{log:()=>{},lateRecoveryTimeoutMs:1000,connect:async()=>({
    close(){},
    async reconcileTransition(job,row){
      trace.push('check '+job.case_id);
      const turn=row.turns.at(-1);
      const at=Date.now();
      Object.assign(turn,{status:'completed',desktop_submit_state:'settled',text:'BOX-281',ended_at:at,
        desktop_settlement_readback:{at,renderer_confirmed:true,finish:'stop',engine_error:false}});
      row.flow_recovery={status:'completed',turnIndex:turn.index,confirmed_at:at,evidence:{renderer_reply_confirmed:false}};
      return true;
    },
    async run(job,row){
      trace.push(job.case_id);
      if(job.case_id==='SES-02')timeOutAcceptedFinalTurn(job,row);
    },
  })});
  assert.deepEqual(trace,['SES-02','check SES-02','SES-01']);
  assert.equal(result.exitCode,0);
  const original=result.rows[0];
  assert.equal(original.status,'completed');
  assert.equal(original.flow_recovery.original_case.status,'timeout');
  assert.equal(original.turns.at(-1).visible_text,undefined);
  assert.equal(original.turns.at(-1).desktop_reply_readback.status,'timeout');
  assert.notEqual(original.grading.evidence,'complete');
});

test('a delayed first-round receipt holds the next workspace until original settlement without passing the unsent follow-up',async t=>{
  const cfg=await fixture(t,['SES-02','SES-01']);
  const trace=[];
  let checks=0;
  const result=await runCampaign(cfg,{log:()=>{},lateRecoveryTimeoutMs:1000,lateRecoveryPollMs:1,connect:async()=>({
    close(){},
    async run(job,row) {
      trace.push(job.case_id);
      if (job.case_id!=='SES-02') return;
      assert.equal(job.prompts.length,2);
      row.workspaceId='ws_original';
      row.turns=[{index:1,status:'running',sessionId:'ses_original',messageID:'msg_original',
        submitted_at:Date.now()-20,desktop_submit_state:'attempted'}];
      throw Object.assign(Error('等待原用户消息超时'),{name:'TimeoutError'});
    },
    async reconcileTransition(job,row) {
      trace.push('check '+job.case_id);
      const [turn]=row.turns;
      if (++checks===1) {
        row.workspace_network=[{workspaceId:row.workspaceId,sessionId:turn.sessionId,messageID:turn.messageID,
          request_id:'original-post',method:'POST',http_status:204,path:'/workspace/ws_original/mobilecoder/session/ses_original/prompt_async',
          started_at:turn.submitted_at+1,response_at:Date.now()}];
        return false;
      }
      if (checks===2) return false;
      turn.desktop_submit_state='settled';
      return true;
    },
  })});
  assert.deepEqual(trace,['SES-02','check SES-02','check SES-02','check SES-02','SES-01']);
  assert.equal(result.rows[0].turns.length,1);
  assert.equal(result.rows[0].status,'timeout');
  assert.equal(result.rows[0].desktop_transition_guard.status,'resolved');
  assert.equal(result.rows[1].status,'completed');
});

test('late settlement budget expires once or stops on cancellation without running the next desktop case',async t=>{
  for (const cancel of [false,true]) {
    const cfg=await fixture(t,['SES-02','SES-01','FIL-01']);
    const actor=new AbortController();
    const cases=[],scopes=[];
    const result=await runCampaign(cfg,{log:()=>{},signal:actor.signal,
      lateRecoveryTimeoutMs:80,lateRecoveryPollMs:5,connect:async()=>({
        close(){},
        reconcileTransition(_job,_row,{signal}) {
          scopes.push(signal);
          if(cancel)actor.abort(Error('测试取消'));
          return false;
        },
        async run(job,row) {
          cases.push(job.case_id);
          timeOutAcceptedFinalTurn(job,row);
        },
      })});
    assert.equal(result.exitCode,2);
    assert.deepEqual(cases,['SES-02']);
    assert.deepEqual(result.rows.map(row=>row.status),['timeout',...(cancel?['cancelled','cancelled']:['blocked','blocked'])]);
    assert.equal(result.rows[0].error.code,'DESKTOP_REPLY_READBACK_TIMEOUT');
    assert.equal(result.rows[0].flow_recovery,undefined);
    if (cancel) assert.equal(scopes.length,1);
    else assert.ok(scopes.length>=2);
    assert.ok(scopes.every(scope=>scope.aborted));
  }
});

test('a case deadline during verification leaves a confirmed desktop flow completed',async t=>{
  const cfg=await fixture(t,['SES-01']);
  cfg.caseTimeoutSeconds=1;
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>timeout(ms===1000?10:ms));
  for (const completed of [true,false]) {
    const result=await runCampaign(cfg,{log:()=>{},connect:async()=>({
      close(){},
      async run(_job,row,{signal}) {
        const now=Date.now();
        row.turns=[{index:1,status:completed?'completed':'running',
          ...(completed?{desktop_reply_readback:{status:'confirmed'},ended_at:now}:{}),started_at:now}];
        await sleep(30);
        assert.equal(signal.aborted,true);
      },
    })});
    assert.equal(result.rows[0].status,completed?'completed':'timeout');
    assert.equal(result.exitCode,completed?0:2);
  }
});

test('a replacement with a different login or unverified binding blocks later desktop cases',async t=>{
  for (const replacement of [['target','origin','server','different-account','login',1],undefined]) {
    const cfg=await fixture(t,['SES-02','SES-01','FIL-01']);
    let attempts=0, closes=0;
    const cases=[];
    const result=await runCampaign(cfg,{log:()=>{},connect:async()=>{
      const connection=++attempts;
      return {
        targetInfo:{build:{productVersion:'fixture'}},
        connectionBinding:connection===1?['target','origin','server','account','login',1]:replacement,
        run:async job=>{
          cases.push(job.case_id);
          throw Object.assign(Error('观察超时'),{name:'TimeoutError',code:'CDP_TIMEOUT'});
        },
        close:async()=>{closes++;},
      };
    }});
    assert.equal(attempts,2);
    assert.equal(closes,2);
    assert.deepEqual(cases,['SES-02']);
    assert.deepEqual(result.rows.map(row=>row.error.code),['CDP_TIMEOUT','DESKTOP_TARGET_CHANGED','DESKTOP_TARGET_CHANGED']);
    assert.deepEqual(result.rows.map(row=>row.status),['timeout','blocked','blocked']);
  }
});

test('a detected target change or build mismatch is fatal for later desktop cases',async t=>{
  for (const phase of ['startup-build','preflight-identity']) {
    const cfg=await fixture(t,['SES-02','SES-01']);
    await writeFile(path.join(cfg.clientRoot,'constants.json'),JSON.stringify({productVersion:'matching'}));
    let attempts=0, runs=0, closes=0;
    const result=await runCampaign(cfg,{log:()=>{},connect:async()=>{
      attempts++;
      return {
        targetInfo:{build:{productVersion:phase==='startup-build'?'different':'matching'}},
        run:async()=>{
          runs++;
          throw Object.assign(Error('原测试窗口身份已变化'),{code:'DESKTOP_TARGET_CHANGED'});
        },
        close:async()=>{closes++;},
      };
    }});
    assert.equal(attempts,1);
    assert.equal(closes,1);
    assert.equal(runs,phase==='startup-build'?0:1);
    assert.deepEqual(result.rows.map(row=>row.status),['blocked','blocked']);
    assert.equal(result.rows[0].error.message,result.rows[1].error.message);
  }
});

test('strict desktop grading uses only an exact trace shared by the two live product registries',async t=>{
  const cfg=await fixture(t);
  const registry=path.join(cfg.clientRoot,'runtime');
  const desktop=path.join(cfg.clientRoot,'apps','desktop','electron');
  const paths=path.join(cfg.clientRoot,'packages','mobilework-paths');
  await Promise.all([desktop,paths,registry].map(dir=>mkdir(dir,{recursive:true})));
  const engine=path.join(registry,'engine-trace-registry.ndjson');
  const model=path.join(registry,'model-trace-registry.ndjson');
  await Promise.all([
    writeFile(path.join(desktop,'app-identity.cjs'),'module.exports={resolveAppIdentity:()=>({dataDirName:"test"})};'),
    writeFile(path.join(paths,'index.mjs'),'export const resolveElectronUserDataDir=()=>null;'),
    writeFile(path.join(desktop,'desktop-path-context.mjs'),
      'export const createDesktopPathContext=()=>({runtime:'+JSON.stringify({engineTraceRegistryPath:engine,modelTraceRegistryPath:model})+'});'),
  ]);
  const workspaceId='ws_fixture', sessionId='ses_fixture';
  const traces=['a'.repeat(32),'b'.repeat(32),'c'.repeat(32)];
  const engineRecord=(messageId,at,traceId,extra={})=>({
    s:sessionId,r:messageId,tp:'00-'+traceId+'-'+'d'.repeat(16)+'-01',at,...extra,
  });
  const modelRecord=(messageId,at,traceId,extra={})=>({
    sessionId,msgId:messageId,traceId,spanId:'e'.repeat(16),modelCallId:'mcall_fixture',at,...extra,
  });
  const append=(file,items)=>appendFile(file,items.map(item=>JSON.stringify(item)+'\n').join(''));
  for (const scenario of ['matched','conflicting','no-operation-id']) {
    // A product-shaped record from an optional file must never close a grading gap.
    const extra=path.join(cfg.clientRoot,'model-trace-registry.ndjson');
    cfg.logFiles=[extra];
    await Promise.all([engine,model,extra].map(file=>writeFile(file,'')));
    const result=await runCampaign(cfg,{log:()=>{},strict:true,connect:async()=>({
      close:async()=>{},
      run:async(job,row,{save})=>{
        const base=Date.now()-5000;
        row.started_at=base-1;
        row.workspaceId=workspaceId;
        row.turns=job.prompts.map((prompt,i)=>{
          const start=base+i*1000;
          return {index:i+1,sessionId,messageID:'msg_'+i,assistant_message_id:'msg_answer'+i,status:'completed',
            started_at:start,submitted_at:start,first_visible_observed_at:start+100,ended_at:start+200,
            operationId:'op_'+(i+1).toString().repeat(64),text:i?'BOX-281':'收到',visible_text:i?'BOX-281':'收到',
            tools:[],steps:[{id:'msg_answer'+i}]};
        });
        row.workspace_network=row.turns.map(turn=>({
          workspaceId,sessionId,messageID:turn.messageID,
          ...(scenario==='no-operation-id'?{}:{operationId:turn.operationId,operation_id_source:'response_header'}),
          http_status:204,method:'POST',
          path:'/workspace/'+workspaceId+'/mobilecoder/session/'+sessionId+'/prompt_async',
          started_at:turn.submitted_at+5,request_id:'fixture-'+turn.index,
        }));
        const [first,second]=row.turns;
        await append(engine,[
          engineRecord(first.messageID,first.submitted_at+10,traces[0]),
          engineRecord(second.messageID,second.submitted_at+10,traces[1]),
          engineRecord(second.messageID,second.submitted_at+10,traces[2]),
        ]);
        await append(model,[
          modelRecord(first.messageID,first.submitted_at+15,traces[0]),
          modelRecord(first.messageID,first.submitted_at+16,traces[0],{spanId:'d'.repeat(16),modelCallId:'mcall_exact_span'}),
          modelRecord(second.messageID,second.submitted_at+15,traces[1]),
          modelRecord(second.messageID,first.submitted_at+15,traces[2]), // too early
          modelRecord(first.messageID,second.submitted_at+15,traces[2]), // wrong user
          modelRecord(second.messageID,second.submitted_at+15,traces[2],{workspaceId:'ws_foreign'}),
          modelRecord(second.messageID,second.submitted_at+15,traces[2],{caseExecutionId:'foreign-execution'}),
          ...(scenario==='conflicting'?[modelRecord(second.messageID,second.submitted_at+20,traces[2])]:[]),
        ]);
        await append(extra,[modelRecord(second.messageID,second.submitted_at+15,traces[2])]);
        await save();
      },
    })});
    const row=result.rows[0];
    assert.equal(row.grading.business,'passed');
    assert.equal(row.turns[0].traceId,traces[0]);
    assert.equal(row.turns[0].trace_evidence.records.length,3);
    assert.deepEqual(row.turns[0].trace_evidence.exactModelSpans.map(entry=>entry.modelCallId),['mcall_exact_span']);
    assert.equal(row.turns[0].steps[0].traceId,undefined);
    const report=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
    const saved=JSON.parse(await readFile(path.join(result.dir,report.cases[0].result),'utf8'));
    assert.equal(saved.turns[0].traceId,traces[0]);
    if (scenario==='matched') {
      assert.equal(row.turns[1].traceId,traces[1]);
      assert.equal(report.cases[0].evidence,'complete');
      assert.equal(result.exitCode,0);
    } else if(scenario==='conflicting') {
      assert.equal(row.turns[1].traceId,undefined);
      assert.deepEqual(row.grading.missing,['第 2 轮 traceId']);
      assert.equal(result.exitCode,2);
    } else {
      assert.equal(row.turns[1].trace_evidence.traceId,traces[1]);
      assert.ok(row.grading.missing.some(label=>label.includes('操作回执')));
      assert.ok(row.grading.missing.every(label=>!label.includes('traceId')));
      assert.equal(result.exitCode,2);
    }
  }
});

test('business assertion failures remain in the report and only gate exit under strict mode',async t=>{
  const cfg=await fixture(t,['SES-01']);
  cfg.validationPlan={
    manifestSha256:'fixture',caseIds:cfg.caseIds,standaloneCaseIds:[],deferred:[],localOnly:false,modules:[],
    chains:[{id:'session',version:'1.0.0',title:'会话',optimization:[],checkpoints:[{
      id:'reply',title:'最终正文',caseIds:['SES-01'],checks:{'SES-01':['最终回复 text 精确匹配']},
    }]}],
  };
  async function connect() {
    return {close(){},async run(_job,row) {
      const started_at=Date.now();
      row.turns=[{index:1,status:'completed',sessionId:'ses_one',messageID:'msg_one',submitted_at:started_at,
        text:'错误编号',visible_text:'错误编号',started_at,ended_at:started_at+10}];
    }};
  }
  for (const strict of [false,true]) {
    const result=await runCampaign(cfg,{log:()=>{},connect,strict});
    assert.equal(result.exitCode,strict?2:0);
    assert.equal(result.rows[0].status,'completed');
    assert.equal(result.rows[0].grading.business,'failed');
    assert.equal(result.validation.scopeStatus,'failed');
    const summary=JSON.parse(await readFile(path.join(result.dir,'run.json'),'utf8'));
    assert.equal(summary.exitGate,strict?'strict':'workflow');
    assert.equal(summary.counts.businessFailed,1);
    assert.equal(summary.counts.strictPassed,0);
  }
});

test('an alias for the same local debug port cannot start a competing batch',async()=>{
  const release=await lockClient('http://localhost:39425');
  try {await assert.rejects(lockClient('http://127.0.0.1:39425'));}finally{await release();}
});
