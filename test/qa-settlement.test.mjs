import assert from 'node:assert/strict';
import {test} from 'node:test';
import {approvalGrace} from '../src/campaign.mjs';
import {runInNewContext} from 'node:vm';
import {failureSurface} from '../src/desktop-settlement.mjs';
import {sandboxAttempts,qaWelcomeStep} from '../src/dev-turn.mjs';

test('沙箱审批按本轮、会话与审批 ID 归属并保留真实取消与耗时',()=>{
  const turn={sessionId:'ses_a',submitted_at:100,tools:[{childSessionId:'ses_child'}]};
  const post=(session,id,extras={})=>({method:'POST',workspaceId:'ws_a',sessionId:session,started_at:110,
    path:'/workspace/ws_a/mobilecoder/sandbox/session/'+session+'/approval/'+id,...extras});
  const net=[post('ses_a','a',{error:'net::ERR_ABORTED',finished_at:10118}),
    post('ses_a','b',{canceled:true,finished_at:410}),post('ses_a','a',{started_at:99}),
    post('ses_child','c',{http_status:200,response_at:205,finished_at:280}),
    post('ses_other','a'),post('ses_a','a',{workspaceId:'ws_other'}),post('ses_a','a',{method:'OPTIONS'}),
    post('ses_a','a/extra'),post('ses_a','a',{sessionId:'ses_other'})];
  const a=sandboxAttempts(net,'ws_a',turn,'a');
  assert.equal(a.length,1);
  assert.equal(a[0].elapsedMs,10008);
  assert.equal(a[0].canceled,true);
  assert.equal(sandboxAttempts(net,'ws_a',turn).length,2);
  assert.equal(sandboxAttempts(net,'ws_a',turn,'b')[0].canceled,true);
  assert.equal(sandboxAttempts(net,'ws_a',turn,'c','ses_child')[0].elapsedMs,95);
  assert.deepEqual(sandboxAttempts(net,'ws_a',turn,'a','ses_other'),[]);
});


test('只给主轮可追溯的新审批子调用一次额外等待，绝不延长已有显式时限',()=>{
  const job={case_id:'INT-02',approval_grace_s:60};
  const task={name:'subagent',callId:'c',status:'running',time:{start:179000},owner_sessionId:'ses_a',owner_messageID:'msg_a'};
  const turn={status:'running',messageID:'msg_a',sessionId:'ses_a',submitted_at:5000,submission_http_status:204,
    engine_user_message_observed_at:6000,tools:[task]};
  const row={turns:[turn]};
  const grace=approvalGrace(job,row,180000);
  assert.equal(grace.seconds,60);
  assert.equal(grace.task_call_id,'c');
  assert.equal(approvalGrace(job,{...row,approval_grace:grace},180005),null);
  assert.equal(approvalGrace({case_id:'INT-02',timeout_s:180},row,180000),null);
  assert.equal(approvalGrace({...job,case_id:'SES-02'},row,180000),null);
  for(const t of [{tools:[]},{tools:[{...task,time:{start:30000}}]},{tools:[{...task,owner_messageID:'msg_other'}]},
    {tools:[{...task,status:'completed'}]},{tools:[task,task]},{later_session_turn_pending:true},{engine_terminal_observed_at:170000},
    {stop_requested:true},{submission_http_status:undefined},{submission_correlation:'ambiguous-http'}]){
    assert.equal(approvalGrace(job,{turns:[{...turn,...t}]},180000),null);
  }
});

const visible={getClientRects:()=>[{}],closest:()=>null};
test('无正文时也按真实面板类型区分沙箱与普通审批，不传出授权令牌',()=>{
  const node={...visible,dataset:{testid:'sandbox-approval-panel',sandboxSessionId:'ses_a',sandboxApprovalId:'a',token:'private'}};
  const env={location:{hash:'#/s'},document:{querySelectorAll:s=>s.startsWith('[data-session-messages')?
    [{...visible,dataset:{messageId:'msg_a'}}]:s.startsWith('[data-permission-request-id]')?[node]:[]}};
  const probe=()=>JSON.parse(JSON.stringify(runInNewContext('('+failureSurface.toString()+')("#/s","msg_a")',env).pending));
  assert.deepEqual(probe(),{kind:'sandbox',sessionId:'ses_a',requestId:'a'});
  node.dataset={permissionRequestId:'per_a'};
  assert.deepEqual(probe(),{kind:'permission',requestId:'per_a'});
});

test('新建工作区只退出明确识别的欢迎引导，保留账户选项、不触发其它对话框',()=>{
  const calls=[],steps=[];
  const button=innerText=>({...visible,innerText,click(){calls.push(innerText);}});
  const welcome={...visible,getAttribute:()=>null,querySelector:()=>({innerText:'欢迎来到 Mobile Work'}),
    querySelectorAll:()=>[button('跳过'),button('开始体验')]};
  const checkbox={checked:true,click(){this.checked=false;calls.push('取消不再提示');}};
  const confirm={...visible,getAttribute:()=>'home-welcome-skip-title',querySelector:s=>s==='input[type="checkbox"]'?checkbox:
    s==='#home-welcome-skip-title'?{innerText:'确认跳过指引，直接开始？'}:null,
    querySelectorAll:()=>[button('直接退出'),button('继续看指引')]};
  const dialogs=[welcome];
  const read=()=>runInNewContext('('+qaWelcomeStep.toString()+')(steps)',{steps,document:{querySelectorAll:()=>dialogs}});
  assert.equal(read(),'skip');steps.push('skip');
  assert.equal(read(),'waiting');
  dialogs.push(confirm);
  assert.equal(read(),'unmute');steps.push('unmute');
  assert.equal(read(),'closed');steps.push('closed');
  assert.equal(read(),'waiting');
  dialogs.push({...welcome,querySelector:()=>({innerText:'其他对话框'})});
  assert.equal(read(),'blocked');
  assert.deepEqual(calls,['跳过','取消不再提示','直接退出']);
});
