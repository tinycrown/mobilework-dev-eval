import test from 'node:test';
import assert from 'node:assert/strict';
import {stagePositions,intervals,calibratedPhases} from '../src/send-stage-probe.mjs';
import {firstSendCapture} from '../src/desktop-send-capture.mjs';
import {matchSocket} from '../src/send-network-evidence.mjs';
import {summarizeFirstSend} from '../src/first-send-metrics.mjs';

const bundle = ['preparing-workspace','creating-session','initializing-session','sending-message']
  .map(n=>'c.onPhase("'+n+'")').join('\r\n')+
  '\u2028f({firstSend:!0,a:1})}finally{await s(x),b()}\nj(p=>p&&{...p,phase:"finalizing-session"}),z(null),f()';

test('bind only unique call sites and account for ECMAScript line separators',()=>{
  const p=stagePositions(bundle);
  assert.deepEqual(p.map(i=>i.lineNumber),[0,1,2,3,4,4,5,5]);
  const lines=bundle.split(/\r\n|[\u2028\n]/);
  assert.deepEqual(p.slice(4).map(i=>lines[i.lineNumber].slice(i.columnNumber,i.columnNumber+2)),['s(','b(','j(','z(']);
  assert.throws(()=>stagePositions(bundle+bundle),/Ambiguous/);
  assert.throws(()=>stagePositions(bundle.replace('sending-message','unsupported')),/Ambiguous/);
});
const current=bundle.replace('s(x),b()}','c(p(),m)}_.current?.cancel(),_.current=$t({pull:p})');
const core=['step1','step2','step3','step4','step5','clear'];
test('first snapshot uses the seed call and either refresh or the success-only backstop',()=>{
  for(const [source,end] of [[bundle.replace('s(x)','c(p(),m)'),'b()'],[current,'_.current']]){
    const line=source.split(/\r\n|[\u2028\n]/)[4];
    const [start,finish]=stagePositions(source).filter(p=>p.phase.startsWith('snapshot'));
    assert.ok(line.startsWith('p()',start.columnNumber));
    assert.ok(line.startsWith(end,finish.columnNumber));
  }
  for(const changed of [current.replace('_.current=','z.current='),current.replace('firstSend:!0','firstSend:!1'),
    current+';h({firstSend:!0,x:1})}finally{await a(),b()}']){
    assert.deepEqual(stagePositions(changed).map(x=>x.phase),core);
  }
});
test('compiled capture retains five phases if the optional snapshot pair cannot be trusted',async()=>{
  for(const [mode,expected] of [['ref','observed'],['property','observed'],['missing','markers-unavailable'],
    ['cancel','breakpoints-unavailable'],['moved','breakpoints-unavailable'],['error','breakpoints-unavailable'],
    ['no-end','missing-or-ambiguous-events']]){
    const source=mode==='missing'?current.replace('firstSend:!0','other:!0'):current;
    const end=stagePositions(source).find(p=>p.phase==='snapshotEnd');
    const row={workspaceId:'w'};
    let closes=0;
    const events=['step1','step2','step3','step4','snapshotBegin','snapshotEnd','step5','clear']
      .map((phase,at)=>({phase,kind:'phase',at})).filter(e=>mode!=='no-end'||e.phase!=='snapshotEnd');
    const cap=firstSendCapture({row,targetInfo:{origin:'http://localhost',rendererBundle:'compiled'},
      connect:async(_,listen)=>({
        close(){closes++},
        async send(method,p){
          if(method==='Debugger.enable')listen('Debugger.scriptParsed',{url:'http://localhost/assets/app-test.js',scriptId:'s'});
          if(method==='Performance.getMetrics')return {metrics:[{name:'NavigationStart',value:1}]};
          if(method==='Runtime.evaluate')return {result:{value:p.expression.startsWith('location')?'#/workspace/w/session':
            p.expression.startsWith('window[')?events:1000}};
          if(method==='Debugger.getScriptSource')return {scriptSource:source};
          if(method==='Debugger.getPossibleBreakpoints'){
            const start={...p.start};
            if(start.lineNumber===end?.lineNumber&&start.columnNumber===end.columnNumber){
              if(mode==='error')throw Error('position unavailable');
              if(mode==='property')start.columnNumber+=2;
              if(mode==='cancel')start.columnNumber+=11;
            }
            return {locations:[start]};
          }
          if(method==='Debugger.setBreakpoint'){
            const actualLocation={...p.location};
            if(mode==='moved'&&p.condition.includes('snapshotEnd'))actualLocation.columnNumber+=11;
            return {actualLocation,breakpointId:p.condition};
          }
          return {};
        }
      })});
    await cap.start(new AbortController().signal);
    await cap.finish();
    assert.equal(closes,1,mode);
    const probe=row.first_send_probe;
    assert.equal(probe.source,'compiled',mode);
    assert.equal(probe.status,'captured',mode);
    assert.equal(probe.snapshotStatus,expected,mode);
    const durations=intervals(probe.events);
    assert.equal(durations.step4.ms,3,mode);
    assert.equal(durations.step5.ms,1,mode);
    assert.equal(durations.snapshotBegin?.ms??null,expected==='observed'?1:null,mode);
  }
});
test('snapshot is nested in step 4 and the synchronous step 5 has its own boundary',()=>{
  const event=(phase,at)=>({phase,at,kind:'phase'});
  const events=['step1','step2','step3','step4','snapshotBegin','snapshotEnd','step5','clear'].map((p,i)=>event(p,i*4));
  const obs=intervals([...events,{kind:'step',at:12}]);
  assert.equal(obs.step4.ms,12);
  assert.equal(obs.step5.ms,4);
  assert.equal(obs.snapshotBegin.ms,4);
  assert.equal(intervals([...events,event('snapshotBegin',16)]).snapshotBegin,null);
  assert.equal(intervals(events.map(e=>e.phase==='snapshotEnd'?{...e,at:25}:e)).snapshotBegin,null);
  assert.equal(intervals(events.map(e=>e.phase==='snapshotBegin'?{...e,at:11}:e)).snapshotBegin,null);
  assert.equal(intervals([...events,event('step3',11)]).step2,null);
  assert.equal(intervals(events.slice(1)).step1,null);
  assert.equal(intervals([event('step4',100),event('step5',10)]).step4,null);
});
test('a 152 ms wall clock step changes the cross-clock offset but not phase duration',()=>{
  const events=[{kind:'click',visible:true,at:30000},{kind:'phase',phase:'step1',at:30020},
    {kind:'step',label:'1',at:30030},{kind:'phase',phase:'step2',at:30100},{kind:'dismiss',at:30170}];
  const turn={submitted_at:29845,desktop_submit_action_returned_at:29850,submission_http_status:204,
    submission_http_response_at:30000,operationId:'a'};
  const a=calibratedPhases({events},{wallTime:29.948,timestamp:12.1},{timeOrigin:20000,navigationStart:2});
  assert.equal(a.correctionMs,-152);
  assert.equal(a.intervals.step1.ms,80);
  assert.equal(summarizeFirstSend(events,turn).status,'unmatched-click');
  assert.equal(summarizeFirstSend(a.events,turn).clickTo204Ms,152);
  assert.throws(()=>calibratedPhases({events},{},{}),/anchor/);
});
test('socket must agree on method, workspace, route, CDP connection and monotonic start',()=>{
  const req={method:'GET',route:'/workspace/:id/config',workspaceId:'ws-a'};
  const res={connectionId:42,timing:{requestTime:100}};
  const candidate={...req,kind:'request',source:1,start:100.0003,segments:[{socket:42}]};
  for(const change of [{method:'OPTIONS'},{workspaceId:'ws-b'},{start:100.006},{segments:[{socket:41}]},{route:'/other'}]){
    const other={...candidate,...change};
    assert.equal(matchSocket(req,res,[other]),null);
    assert.equal(matchSocket(req,res,[other,candidate]),candidate);
  }
  assert.equal(matchSocket(req,res,[candidate,{...candidate,source:2}]),null);
});
