import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,readdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {projectRoot} from '../src/config.mjs';
import {firstSendCapture} from '../src/desktop-send-capture.mjs';
import {desktopSample,instanceEvidence,parseStartup} from '../src/desktop-send-evidence.mjs';
import {compareDiagnostics,summarizeSends,renderDiagnostics} from '../src/perf-diagnostics.mjs';
import {appendPerfHistory} from '../src/perf-compare.mjs';
import {serviceRecord,timingFile} from '../src/dev-service-timing.mjs';
import {bootResults,sendResults,suitePlan,tiers} from '../src/perf-suite.mjs';

const times=['step1','step2','step3','step4','step5','clear'];
const turn={submitted_at:1000,submit_request_id:'p',sessionId:'ses_1',messageID:'msg_1',
  submission_http_started_at:1400,submission_http_status:204,operationId:'op_1',submission_http_response_at:1440,
  create_session_http:{started_at:1120,response_at:1160,http_status:200}};
const row={case_id:'SES-02',workspaceId:'w',turns:[turn],first_send_probe:{
  status:'captured',source:'compiled',clock:{timeOrigin:1000,navigationStart:1},events:[
    {kind:'click',at:1001,visible:true},{kind:'step',at:1002,label:'1'},
    ...times.map((phase,i)=>({kind:'phase',phase,at:1010+i*100})),{kind:'dismiss',at:1520}]}};
const submission={requestId:'p',workspaceId:'w',originKey:'s',timestamp:1.4,wallTime:1.4,method:'POST',route:'/workspace/:id/mobilecoder/session/:id/prompt_async',
  httpStatus:204,responseMs:40,toSendMs:22,waitHeadersMs:16};
const server={...submission,status:204,serverEndMs:1439,durationMs:12};

test('service timings are scoped to process lifetime and discard raw paths, headers and bodies',()=>{
  const item=serviceRecord('dev: '+JSON.stringify({timeUnixNano:1450000000,attributes:{
    path:'/workspace/ws_test/mobilecoder/session/ses_private/prompt_async?access_token=secret',method:'POST',
    durationMs:3,status:204,authorization:'private',body:'private'}}));
  assert.equal(item.workspaceId,'ws_test');
  assert.equal(item.serverEndMs,1450);
  assert.doesNotMatch(JSON.stringify(item),/private|secret/);
  assert.equal(serviceRecord('GET /query 200 4ms'),undefined);
  const p={pid:2,userDataDir:'/private/path',creationId:'one'};
  assert.notEqual(timingFile(p),timingFile({...p,creationId:'two'}));
  assert.equal(timingFile({...p,creationId:null}),undefined);
});

test('MW-31/34/35 join the exact finished session response and distinct provider views',()=>{
  const own={...row,turns:[{...turn,create_session_http:{...turn.create_session_http,request_id:'create'}}]};
  const create={...submission,requestId:'create',route:'/workspace/:id/mobilecoder/session',httpStatus:200,
    wallTime:1.12,timestamp:1.12,responseTick:1.14,endTick:1.17};
  const p={...submission,wallTime:1.35,timestamp:1.35,responseTick:1.38};
  own.turns[0].submission_http_started_at=1350;
  const provider={...create,method:'GET',requestId:'prov',route:'/workspace/:id/mobilecoder/provider',encodedBytes:3000,providerView:'connected'};
  const d=desktopSample(own,[p,create,provider,{...provider,workspaceId:'other'}]).diagnostics;
  assert.equal(d.createBodyToStep3Ms,40);
  assert.equal(d.acceptedToStep5Ms,30);
  assert.deepEqual(d.providers,[{view:'connected',encodedBytes:3000,status:200}]);
  assert.equal(desktopSample(own,[p,create,create]).diagnostics.createBodyToStep3Ms,null);
  assert.equal(desktopSample(own,[p,{...create,failed:true}]).diagnostics.createBodyToStep3Ms,null);
});

test('first send uses the original receipt and leaves unobserved or ambiguous data unknown',()=>{
  const s=desktopSample(row,[submission],[server]);
  assert.equal(s.metrics.acceptedToDismissMs,80);
  assert.equal(s.intervals.step5.ms,100);
  assert.equal(s.requests[0].serverMs,12);
  assert.equal(s.requests[0].toSendMs,22);
  const without={...row,turns:[{...turn,operationId:null}]};
  assert.equal(desktopSample(without,[submission]).intervals.step2.ms,100);
  assert.equal(desktopSample(without,[{...submission,httpStatus:500}]).status,'unmatched-submit');
  assert.equal(desktopSample(without,[submission,submission]).status,'unmatched-submit');
  assert.equal(desktopSample(without,[submission]).metrics.operationId,null);
  assert.equal(desktopSample(row,[submission],[server,server]).requests[0].serverMs,null);
  assert.equal(desktopSample(row,[submission,submission]).status,'unmatched-submit');
  assert.equal(desktopSample(row,[{...submission,workspaceId:'other'}]).status,'unmatched-submit');
  assert.equal(desktopSample({...row,turns:[{...turn,submission_correlation:'ambiguous-http'}]},[submission]).status,'unmatched-submit');
  assert.equal(desktopSample({...row,first_send_probe:{...row.first_send_probe,clock:undefined}},[submission]).status,'missing-clock');
  const dom={...row.first_send_probe,events:row.first_send_probe.events.filter(e=>!e.phase)};
  assert.equal(desktopSample({...row,first_send_probe:dom},[submission]).intervals.step3,null);
});

test('a missing bundle uses the DOM and detaches both diagnostic sessions',async()=>{
  let closes=0;
  const output={workspaceId:'w'};
  const cap=firstSendCapture({row:output,targetInfo:{rendererBundle:'compiled'},connect:async()=>({
    close(){closes++},
    async send(name,p){
      if(name==='Performance.getMetrics')return {metrics:[{name:'NavigationStart',value:1}]};
      if(name==='Runtime.evaluate')return {result:{value:p.expression.startsWith('location')?'#/workspace/w/session':
        p.expression.startsWith('window[')?[]:1000}};
      return {};
    }
  })});
  await cap.start(new AbortController().signal);
  await cap.finish();
  await cap.finish();
  assert.equal(output.first_send_probe.source,'dom');
  assert.equal(output.first_send_probe.status,'captured');
  assert.equal(closes,2);
  const unavailable=firstSendCapture({row:output,targetInfo:{},connect:async()=>{throw Error('unavailable')}});
  await unavailable.start(new AbortController().signal);
  await unavailable.finish();
  assert.equal(output.first_send_probe.status,'unavailable');
});

test('session, PID, engine run, actual directory and create window jointly scope duplicate detection',()=>{
  const create={pid:17,run:'r',id:'ses_1',dir:'/qa/session',service:'session',message:'created',at:1155};
  const init={...create,message:'creating instance',at:1130};
  const rows=[create,init,{...init,at:1140},{...init,pid:18},{...init,run:'q'},{...init,dir:'/qa/other'},{...init,at:10}];
  assert.equal(instanceEvidence(turn,rows).instances,2);
  assert.equal(instanceEvidence(turn,[create]),null);
  assert.equal(instanceEvidence(turn,[...rows,create]),null);
});

test('startup evidence follows only the current launch, and no components is distinct from reuse',()=>{
  const time='2026-12-14 11:00:00',start=Date.parse(time.replace(' ','T'));
  const first=time+' [INFO] [main] MobileWork starting: version=dev';
  const ready=time+' [INFO] [main] [components] ready 耗时 0.3s，worker=true，resources={"extracted":[]} sidecars={"skipped":[]}';
  assert.equal(parseStartup([first,ready],start).status,'no-components');
  assert.equal(parseStartup([first,ready.replace('"skipped":[]','"skipped":["python"]')],start).status,'reused');
  assert.equal(parseStartup([first,ready],start-80000).status,'unmatched-start');
  assert.equal(parseStartup([first,ready,first],start).status,'unmatched-start');
});

function sendFixture(){
  const samples=tiers.map(history=>({history,tag:'n'+history+'-1',currentWorkspace:[],captureLoss:false,
    terminal:{replies:[{finish:'stop'}]},intervals:Object.fromEntries(times.map(k=>[k,{ms:1}])),
    metrics:{status:'observed',messageID:'m'+history,sessionId:'s'+history,operationId:'o'+history,clickTo204Ms:320,clickToDismissMs:410}}));
  const engine=samples.map(s=>({session:s.metrics.sessionId,tag:s.tag,status:'matched',instances:2,dualSpelling:true}));
  const paths=['mixed','native','forward'].flatMap(mode=>Array.from({length:6},(_,i)=>({mode,round:i+1,post:{ms:5},instances:[{}]})));
  return {samples,engine,paths};
}
test('the stress plan is separate, checks coverage and never equates acceptance with an answer',()=>{
  assert.equal(suitePlan('all').requests,20);
  assert.equal(suitePlan('boot').requests,0);
  assert.throws(()=>suitePlan('send',6));
  const {samples,engine,paths}=sendFixture();
  samples[1].terminal.guard=true;
  const {groups,cases}=sendResults(samples,engine,paths,1);
  assert.equal(groups[0].duplicates,1);
  assert.equal(cases[0].normal,3);
  samples[2].captureLoss=true;
  assert.throws(()=>sendResults(samples,engine,paths,1),/轨迹/);
  samples[2].captureLoss=false;
  samples[1].metrics.operationId=samples[2].metrics.operationId;
  assert.throws(()=>sendResults(samples,engine,paths,1),/回执/);
});
test('baseline comparison guards coverage and writes compact history without request payloads',async t=>{
  const build=x=>({groups:[summarizeSends(Array.from({length:3},()=>({metrics:{status:'observed',clickTo204Ms:x}})))]});
  const d=build(1300);
  const base=build(1000);
  d.comparison=compareDiagnostics(d,base);
  assert.equal(d.comparison.alerts.length,1);
  assert.equal(compareDiagnostics(build(1100),base).alerts.length,0);
  assert.equal(compareDiagnostics(d,base,{reasons:['平台']}).deltas[0].deltaMs,null);
  assert.match(renderDiagnostics(d).join('\n'),/退化告警/);
  const out=await mkdtemp(path.join(tmpdir(),'mw-hist-'));
  t.after(()=>rm(out,{recursive:true,force:true}));
  const file=await appendPerfHistory(out,{runId:'a',ended_at:2,diagnostics:d});
  const r=JSON.parse(await readFile(file,'utf8'));
  assert.equal(r.diagnostics.groups[0].medianMs['desktop.accepted'],1300);
  assert.equal(r.diagnostics.alerts,1);
});

function bootFixture(){
  const archiveFiles=['presets','mobilecoder-plugin-seed','node','python'].map(name=>({name,sha256:'1'.repeat(64)}));
  const stats=[1,2,3,4].map(group=>({name:'r1-c'+group,group,cold:130,warm:20,ok:true}));
  const markers=[{allValid:true,restored:30,missing:100,extracted:['python']}];
  const samples=['test','extract','single','empty','split'].flatMap(mode=>[1,2,3].map(round=>({mode,round,ms:100})));
  return {stats,markers,archiveFiles,files:{sha256:archiveFiles[3].sha256,samples}};
}
test('boot verification rejects unknown resources and incomplete schedules',()=>{
  const boot=bootFixture();
  assert.equal(bootResults(boot,1).cases.length,2);
  assert.throws(()=>bootResults(boot,3));
  assert.throws(()=>bootResults({...boot,files:{sha256:'x'}},1));
  boot.files.samples.pop();
  assert.throws(()=>bootResults(boot,1));
});
test('CLI plan and offline replay never call the live drivers or inflate trend history',async t=>{
  const out=await mkdtemp(path.join(tmpdir(),'mw-perf-cli-'));
  t.after(()=>rm(out,{recursive:true,force:true}));
  const invoke=(...args)=>spawnSync(process.execPath,['scripts/perf-suite.mjs',...args],{cwd:projectRoot,windowsHide:true,encoding:'utf8'});
  for(const scope of ['send','all','boot'])assert.equal(invoke(scope,'--plan','--output',out).status,0);
  assert.deepEqual(await readdir(out),[]);
  await writeFile(path.join(out,'boot-summary.json'),JSON.stringify(bootFixture()));
  const r=invoke('boot','--from',out,'--boot-rounds','1','--output',out);
  assert.equal(r.status,0,r.stderr);
  const files=await readdir(out);
  assert.ok(!files.includes('perf-history.ndjson'));
  const target=path.join(out,files.find(x=>x.startsWith('perf-boot-')));
  const report=JSON.parse(await readFile(path.join(target,'run.json'),'utf8'));
  assert.equal(report.status,'completed');
  assert.deepEqual(report.steps,[]);
  assert.match(await readFile(path.join(target,'报告.md'),'utf8'),/离线回放/);
});
