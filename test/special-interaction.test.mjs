import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { observeEngine } from '../src/dev-observation.mjs';
import { clickReceiptCard, memberResult, previewReceipt, receiptTranscriptReady, registeredFile, runSpecialInteraction, selectTeam, sessionPlacement } from '../src/special-interaction.mjs';

test('a grouped delivery card can be opened for its own turn and ambiguous session cards are ignored',()=>{
  let clicks=0;
  const visible=()=>[{}];
  const button={click:()=>{clicks++;}};
  const label={textContent:'receipt.md',getClientRects:visible,closest:()=>button};
  const group={querySelectorAll:()=>[label],contains:el=>el===button};
  const owner={dataset:{messageId:'asst'},getClientRects:visible,closest:()=>group,querySelectorAll:()=>[]};
  const user={dataset:{messageId:'user'},getClientRects:visible};
  const transcript={
    querySelectorAll:selector=>selector.includes('assistant')?[owner]:selector.includes('user')?[user]:[label],
    contains:el=>el===button,
  };
  const context={document:{querySelector:()=>transcript},location:{hash:'#owned'}};
  const click=(hash,assistant,userId)=>runInNewContext('('+clickReceiptCard.toString()+')(...args)',{...context,args:[hash,assistant,userId]});
  assert.equal(click('#owned','asst','user'),true);
  assert.equal(click('#other','asst','user'),false);
  assert.equal(click('#owned','missing','another-user'),false);
  const originalQuery=transcript.querySelectorAll;
  transcript.querySelectorAll=selector=>selector.includes('user')?[user,{...user,dataset:{messageId:'other'}}]:originalQuery(selector);
  assert.equal(click('#owned','missing','user'),false);
  assert.equal(clicks,1);
});

test('only the read-only preview is retried after a CDP timeout',async()=>{
  const timeout=Object.assign(Error('fixture timeout'),{code:'CDP_TIMEOUT'});
  const signal=new AbortController().signal;
  for(const failedStage of ['preview','click']){
    const calls=[];
    const client={async send(method,{expression},options){
      assert.equal(method,'Runtime.evaluate');
      assert.equal(options.signal,signal);
      const stage=expression.includes('const tabs=')?'preview':expression.includes('function clickReceiptCard')?'click':'transcript';
      calls.push(stage);
      if(stage===failedStage&&calls.filter(item=>item===stage).length===1)throw timeout;
      return {result:{value:stage==='preview'?{name:'receipt.md'}:true}};
    }};
    const result=previewReceipt({client,ws:{id:'ws_fixture'},signal},'asst','ses_fixture','msg_user');
    if(failedStage==='preview'){
      assert.deepEqual(await result,{name:'receipt.md'});
      assert.deepEqual(calls,['transcript','click','preview','preview']);
    }else{
      assert.deepEqual(await result,{name:'receipt.md'});
      assert.deepEqual(calls,['transcript','click','preview']);
    }
  }
});

test('receipt verification requires original user and final assistant in the same active transcript',()=>{
  const node=(id,hidden=false)=>({dataset:{messageId:id},getClientRects:()=>[{}],closest:()=>hidden?{}:null});
  let transcripts=[];
  const create=(user,assistant)=>({querySelectorAll:selector=>selector.includes('user')?[user]:[assistant]});
  const document={querySelectorAll:()=>transcripts};
  const location={hash:'#/target'};
  const args=['#/target','expected-user','expected-assistant'];
  const ready=()=>runInNewContext('('+receiptTranscriptReady.toString()+')(...args)',{document,location,args});
  transcripts=[create(node('expected-user'),node('expected-assistant',true))];
  assert.equal(ready(),false);
  transcripts=[create(node('expected-user'),node('other')),create(node('other'),node('expected-assistant'))];
  assert.equal(ready(),false);
  transcripts=[create(node('expected-user'),node('expected-assistant'))];
  assert.equal(ready(),true);
  location.hash='#/different-session';
  assert.equal(ready(),false);
});

test('each local session must own the exact subdirectory assigned in the product map',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-session-owner-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const assigned=path.join(root,'2026-12-02-10-30-21'),other=path.join(root,'2026-12-02-10-31-00');
  await Promise.all([mkdir(assigned),mkdir(other)]);
  await writeFile(path.join(root,'.mobilework-sessions.json'),JSON.stringify({version:1,sessions:{ses_one:path.basename(assigned),ses_two:path.basename(other)}}));
  assert.equal((await sessionPlacement({id:'ses_one',directory:assigned},root)).matched,true);
  assert.equal((await sessionPlacement({id:'ses_one',directory:other},root)).matched,false);
  assert.equal((await sessionPlacement({id:'ses_absent',directory:assigned},root)).matched,false);
  assert.equal((await sessionPlacement({id:'ses_one',directory:os.tmpdir()},root)).matched,false);
});

test('team selection requires two distinct available members and an eligible lead',()=>{
  const entries=[{id:'team',packageType:'team',name:'测试团队',primaryAgentId:'lead',subagentIds:['a','b','a','lead','missing']}];
  const agents=[{id:'lead',mode:'primary'},{id:'a',mode:'all'},{id:'b',mode:'subagent'}];
  assert.deepEqual(selectTeam(entries,agents).members,['a','b']);
  assert.equal(selectTeam(entries,agents.slice(0,2)),undefined);
  assert.equal(selectTeam(entries,[{id:'lead',mode:'subagent'},...agents.slice(1)]),undefined);
});

test('delegation must resolve a completed reply to a user message from the matching member in the child of this parent',()=>{
  const team={members:['a','b']},parent='ses_parent',sid='ses_child';
  const part={assistantId:'msg_assistant',callID:'call1',state:{status:'completed',input:{subagent_type:'a'},metadata:{sessionId:sid}}};
  const child={id:sid,parentID:parent};
  const msgs=[{info:{id:'usr',role:'user',sessionID:sid,agent:'a'}},
    {info:{id:'asst',role:'assistant',sessionID:sid,parentID:'usr',agent:'a',time:{completed:123},finish:'stop'},parts:[{type:'text',text:'已分析。'}]}];
  assert.equal(memberResult(part,child,msgs,team,parent).passed,true);
  assert.equal(memberResult(part,{...child,parentID:'ses_other'},msgs,team,parent).passed,false);
  assert.equal(memberResult(part,child,[msgs[1]],team,parent).passed,false);
  assert.equal(memberResult(part,child,[msgs[0],{...msgs[1],info:{...msgs[1].info,agent:'b'}}],team,parent).passed,false);
  assert.equal(memberResult(part,child,[msgs[0],{...msgs[1],info:{...msgs[1].info,finish:'tool-calls'}}],team,parent).passed,false);
});

test('receipt must name the original file in this workspace and include its registered key',()=>{
  const workspace=path.resolve('workspace'), file=path.join(workspace,'output','receipt.md');
  const tool=(f)=>({tool:'result_file',state:{status:'completed',output:JSON.stringify({ok:true,files:[f]})}});
  const expected={source:'output/receipt.md',target:'outbox/copy.md',key:'registered-file'};
  assert.deepEqual(registeredFile(tool(expected),file,workspace),expected);
  assert.equal(registeredFile(tool({...expected,source:'receipt.md'}),file,workspace),null);
  assert.equal(registeredFile(tool({...expected,key:null}),file,workspace),null);
});

async function receiptFixture(t){
  const folder=await mkdtemp(path.join(os.tmpdir(),'mw-special-skill-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const workspace=path.join(folder,'workspace'),input_dir=path.join(workspace,'input');
  const output_dir=path.join(workspace,'output'),fixtures=path.join(folder,'fixtures');
  await Promise.all([input_dir,output_dir,fixtures].map(dir=>mkdir(dir,{recursive:true})));
  const inputs=[];
  for(const [source,body] of [['03-skills/inputs/qa-receipt/SKILL.md','---\nname: qa-receipt\n---\nSKILL-3751'],['01-files/inputs/work-order.txt','MW-TEST-021']]){
    const file=path.join(fixtures,path.basename(source));
    await writeFile(file,body);
    inputs.push({source,path:file,sha256:createHash('sha256').update(body).digest('hex')});
  }
  const job={case_id:'INT-05',run_id:'unit',folder,workspace,input_dir,output_dir,timeout_s:5,permission_mode:'full',
    prompts:['请处理此工单。'],attachments:[],inputs};
  return {job,skillFile:path.join(workspace,'.mobile-coder','skills','qa-receipt','SKILL.md'),
    orderFile:path.join(input_dir,'work-order.txt'),outputFile:path.join(output_dir,'receipt.md')};
}

test('a workspace registration outside the case directory prevents desktop submission',async t=>{
  const {job}=await receiptFixture(t);
  const row={turns:[]},signal=AbortSignal.timeout(5000),save=async()=>{};
  const desktop={run:async(job,row,{exercise})=>exercise({
    job,row,signal,save,ws:{id:'ws_fixture',path:job.folder},
    readEngine:async()=>assert.fail('Unexpected engine request'),
    engineWrite:async()=>assert.fail('Unexpected engine write'),
    client:{send:async()=>assert.fail('Unexpected desktop action')},
  })};
  await assert.rejects(runSpecialInteraction(job,row,{getDesktop:async()=>desktop,signal,save}),/注册的工作区目录与本题不符/);
  assert.deepEqual(row.turns,[]);
  const proof=JSON.parse(await readFile(path.join(job.folder,'interaction-observations.json'),'utf8'));
  assert.match(proof.lastError.message,/未发送提示词/);
});

test('INT-05 sends via the renderer and verifies the scoped engine receipt before opening the real preview',async t=>{
  for (const variant of ['original prompt','delayed skill discovery','incomplete skill catalog','mismatched persisted prompt',
    'desktop output unavailable','engine evidence unavailable','preview unavailable']) await t.test(variant,async t=>{
    const {job,skillFile,orderFile,outputFile}=await receiptFixture(t);
    const correctPrompt=variant!=='mismatched persisted prompt';
    const desktopAvailable=variant!=='desktop output unavailable';
    const engineEvidenceAvailable=variant!=='engine evidence unavailable';
    const previewAvailable=variant!=='preview unavailable';
    const engineChecks=['passed',!correctPrompt?'failed':engineEvidenceAvailable?'passed':'unverified',
      correctPrompt&&engineEvidenceAvailable?'passed':'unverified','unverified'];
    const signal=AbortSignal.timeout(5000);
    const ws={id:'ws_fixture',path:job.workspace},sid='ses_fixture',messageID='msg_user';
    const owner='msg_delivery',finalId='msg_final',operationId='op_'+'a'.repeat(64);
    const row={turns:[]},network=[],actions=[];
    let draft='',submittedPrompt,lastSavedChecks,skillReads=0;
    const save=async()=>{ lastSavedChecks=row.special?.checks.map(check=>check.status); };
    const baseRoute='#/workspace/'+ws.id+'/session';
    const editor={
      get innerText(){return draft;},
      get textContent(){return draft;},
      getAttribute(){return null;},
      querySelector(){return null;},
      focus(){document.activeElement=this;},
    };
    const button={click(){
      actions.push('send');
      assert.equal(submittedPrompt,undefined);
      assert.match(draft,/qa-receipt/);
      assert.ok(draft.includes(orderFile)&&draft.includes(outputFile));
      submittedPrompt=draft;
      draft='';
      const now=Date.now();
      network.push({method:'POST',workspaceId:ws.id,sessionId:sid,messageID,http_status:204,
        request_id:'req_prompt',path:'/workspace/'+ws.id+'/mobilecoder/session/'+sid+'/prompt_async',
        started_at:now,response_at:now,operationId,operation_id_source:'response_header'});
    }};
    const document={activeElement:null,querySelector(selector){
      if(selector.includes('data-lexical-editor'))return editor;
      if(selector.includes('运行任务'))return button;
      assert.fail('Unexpected fixture selector '+selector);
    }};
    const dom={document,location:{hash:baseRoute}};
    const client={async send(method,params){
      if(method==='Input.insertText'){
        actions.push('input');
        draft+=params.text;
        return {};
      }
      assert.equal(method,'Runtime.evaluate');
      const {expression}=params;
      let value=true;
      if(expression.includes('function clickReceiptCard')){
        assert.match(expression,/msg_delivery/);
        assert.match(expression,/msg_final/);
        actions.push('card');
      }else if(expression.includes('const tabs=')){
        actions.push('preview');
        if(!previewAvailable)throw Object.assign(Error('预览内容等待超时'),{name:'TimeoutError'});
        value={name:'receipt.md',values:['MW-TEST-021','SKILL-3751']};
      }else if(expression.includes('modelRejected:')){
        value={users:[],modelRejected:false};
      }else if(expression.includes('!prior.includes')){
        assert.ok(submittedPrompt);
        dom.location.hash=baseRoute+'/'+sid;
        value={id:messageID,route:dom.location.hash,state:'matched'};
      }else if(expression.includes('.markdown-content.prose') && !expression.includes('function watchTranscript(')){
        assert.deepEqual(lastSavedChecks,engineChecks);
        if (!desktopAvailable) throw Object.assign(Error('桌面回读已断开'),{code:'CDP_CONNECTION_LOST'});
        value={text:'已交付',stopped:true};
      }else if(expression.includes('const picker=document.querySelector')){
        value=[];
      }else if(expression.includes('el.focus()')||expression.includes('function draftTextOrSubmit(')||
        expression.includes('s=>document.activeElement===document.querySelector(s)')){
        value=runInNewContext(expression,dom);
      }
      return {result:{value}};
    }};
    const tool=(tool,callID,input,output)=>({type:'tool',tool,callID,state:{status:'completed',input,output}});
    const parent={role:'assistant',sessionID:sid,parentID:messageID};
    const readEngine=async route=>{
      if(route==='/skill'){
        skillReads++;
        assert.equal(submittedPrompt,undefined);
        if(variant==='delayed skill discovery'&&skillReads===1)
          throw Object.assign(Error('技能目录暂未就绪'),{code:'WORKSPACE_REQUEST_TIMEOUT'});
        if(variant==='incomplete skill catalog'&&skillReads===1)return [{name:'qa-receipt',scope:'global',location:skillFile,content:'尚未刷新'}];
        return [{name:'qa-receipt',scope:'project',location:skillFile,content:await readFile(skillFile,'utf8')}];
      }
      if(route==='/session/'+sid){
        if(!engineEvidenceAvailable)throw Object.assign(Error('会话证据读取超时'),{code:'WORKSPACE_REQUEST_TIMEOUT'});
        return {id:sid,directory:job.workspace};
      }
      assert.equal(route,'/session/'+sid+'/message');
      assert.ok(submittedPrompt);
      await writeFile(outputFile,'工单 MW-TEST-021 和核验 SKILL-3751');
      const messages=[
        {info:{role:'user',sessionID:sid,id:messageID},parts:[{id:'prt_prompt',type:'text',text:correctPrompt?submittedPrompt:'另一条题面'}]},
        {info:{...parent,id:owner,time:{completed:1},finish:'tool-calls'},parts:[
          tool('skill','call_skill',{name:'qa-receipt'},'SKILL-3751'),
          tool('read','call_read',{filePath:orderFile},'MW-TEST-021'),
          tool('result_file','call_file',{},JSON.stringify({ok:true,files:[{source:outputFile,target:outputFile,key:'register-path'}]})),
        ]},
        {info:{...parent,id:finalId,time:{completed:2},finish:'stop'},parts:[{type:'text',text:'已交付'}]},
      ];
      await observeEngine(messages,row.turns[0],save,job.folder);
      return messages;
    };
    const desktop={run:async(job,row,{exercise})=>exercise({
      job,row,signal,save,ws,client,network,readEngine,
      engineWrite:async()=>assert.fail('INT-05 may only submit from the desktop UI'),
      readWorkspace:async()=>({state:'applied',appliedRevision:'abc'}),
    })};
    const run=runSpecialInteraction(job,row,{getDesktop:async()=>desktop,signal,save});
    if(desktopAvailable){
      await run;
      const previewAttempted=correctPrompt&&engineEvidenceAvailable;
      assert.deepEqual(row.special.checks.map(check=>check.status),previewAttempted&&previewAvailable ? Array(4).fill('passed') : engineChecks);
      assert.deepEqual(actions,previewAttempted?['input','send','card','preview']:['input','send']);
      assert.equal(skillReads,['delayed skill discovery','incomplete skill catalog'].includes(variant)?2:1);
      if(variant==='delayed skill discovery')assert.equal(row.special.engine_poll_timeouts,1);
      assert.equal(row.turns[0].status,'completed');
      assert.equal(row.turns[0].assistant_message_id,finalId);
      if(previewAttempted){
        assert.equal(row.special.receipt.callId,'call_file');
        assert.equal(row.special.submission.operationId,operationId);
        assert.equal(row.special.submission.channel,'desktop');
        assert.deepEqual(row.special.submission.partIds,['prt_prompt']);
      }
      if(previewAttempted&&previewAvailable)assert.equal(row.special.preview.name,'receipt.md');
      else assert.equal(row.special.preview,undefined);
      if(!previewAvailable)assert.equal(row.special.checks[3].error.type,'TimeoutError');
    }else{
      await assert.rejects(run,/桌面回读已断开/);
      assert.deepEqual(actions,['input','send']);
      const saved=JSON.parse(await readFile(path.join(job.folder,'interaction-observations.json'),'utf8'));
      assert.deepEqual(saved.checks.map(check=>check.status),engineChecks);
      assert.equal(saved.engineTerminal?.assistantId,finalId);
      assert.equal(saved.preview,undefined);
    }
  });
});

test('team runs bind only the scoped accepted operation receipt to the persisted submitted user',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mw-special-operation-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const idsDir=path.join(root,'packages','types','src');
  await mkdir(idsDir,{recursive:true});
  const messageID='msg_0123456789abABCDEFGHIJKLMN';
  const partId='prt_0123456789abABCDEFGHIJKLMN';
  await writeFile(path.join(idsDir,'prompt-request-id.mjs'),`
    export function withStablePromptIds(parts){
      return {messageID:'${messageID}',parts:parts.map(part=>({...part,id:'${partId}'}))};
    }
  `);
  const team={id:'team',name:'测试团队',packageType:'team',primaryAgentId:'lead',subagentIds:['a','b']};
  const agents=[{id:'lead',mode:'primary'},{id:'a',mode:'subagent'},{id:'b',mode:'subagent'}];
  const operationId='op_'+'a'.repeat(64);
  for(const [label,receiptOverrides] of [
    ['matched receipt',{}],
    ['late exact roles',{}],
    ['child evidence unavailable',{}],
    ['receipt from another workspace',{workspaceId:'ws_other'}],
    ['receipt for another message',{messageID:'msg_other'}],
    ['receipt without response header',{operationId:null,operation_id_source:null}],
    ['receipt lost after dispatch',null],
    ['socket reset after dispatch',null],
    ['gateway response after dispatch',null],
    ['auth rejected before dispatch',null],
  ])await t.test(label,async()=>{
    const folder=await mkdtemp(path.join(root,'case-'));
    const workspace=path.join(folder,'workspace');
    await mkdir(workspace);
    const job={case_id:'INT-01',run_id:'operation-'+label,folder,workspace,prompts:['周三交付，审批尚未通过。'],timeout_s:3};
    const row={turns:[],workspaceId:'ws_qa'}, signal=AbortSignal.timeout(6000);
    let savedSubmit;
    const save=async()=>{ if(row.turns[0])savedSubmit=JSON.parse(JSON.stringify(row.turns[0])); };
    const sid='ses_parent';
    let sent,reads=0,agentReads=0,childReads=0;
    const assistant=(sessionID,parentID,agent,parts)=>({
      info:{sessionID,parentID,agent,id:'msg_answer_'+agent,role:'assistant',time:{completed:1},finish:'stop'},parts
    });
    const readEngine=async route=>{
      if(route==='/agent')return ++agentReads===1&&label==='late exact roles'?agents.slice(0,1):agents;
      if(route==='/session/'+sid+'/message'){
        reads++;
        if(reads===1){
          // An earlier user with identical text and a completed reply cannot validate this request.
          return [
            {info:{sessionID:sid,id:'msg_other',role:'user'},parts:sent.parts},
            assistant(sid,'msg_other','lead',[{type:'text',text:'旧回复'}])
          ];
        }
        assert.equal(row.turns[0].operationId,undefined);
        return [
          {info:{sessionID:sid,id:messageID,role:'user'},parts:sent.parts},
          assistant(sid,messageID,'lead',[
            ...['a','b'].map(member=>({type:'tool',tool:'subagent',callID:'call_'+member,
              state:{status:'completed',input:{subagent_type:member},metadata:{sessionId:'ses_'+member}}})),
            {type:'text',text:job.prompts[0]}
          ])
        ];
      }
      const [,member,messages]=/^\/session\/ses_([ab])(\/message)?$/.exec(route);
      if(label==='child evidence unavailable'&&member==='a')throw Error('子会话读取失败');
      if(label==='late exact roles'&&member==='a'&&messages&&++childReads===1)return [];
      const sessionID='ses_'+member;
      return messages ? [
        {info:{sessionID,id:'msg_child_'+member,role:'user',agent:member}},
        assistant(sessionID,'msg_child_'+member,member,[{type:'text',text:'结果'}])
      ] : {id:sessionID,parentID:sid};
    };
    const engineWrite=async (route,data,options)=>{
      if(route==='/session')return {id:sid,directory:workspace};
      assert.equal(route,'/session/'+sid+'/prompt_async');
      assert.equal(options?.receipt,true);
      assert.equal(sent,undefined);
      assert.equal(data.messageID,messageID);
      assert.deepEqual(data.parts.map(part=>part.id),[partId]);
      assert.ok(Number.isFinite(savedSubmit.submitted_at));
      assert.equal(savedSubmit.desktop_submit_state,'attempted');
      assert.equal(savedSubmit.messageID,messageID);
      assert.deepEqual(savedSubmit.submitted_part_ids,[partId]);
      sent=data;
      if (label==='socket reset after dispatch') throw new TypeError('socket closed',{cause:{code:'ECONNRESET'}});
      if (label==='gateway response after dispatch') throw Object.assign(Error('worker unavailable'),{httpStatus:502});
      if (label==='auth rejected before dispatch') throw Object.assign(Error('auth rejected'),{httpStatus:403});
      if (!receiptOverrides) throw Object.assign(Error('fixture receipt timed out'),{code:'WORKSPACE_REQUEST_TIMEOUT'});
      return {status:204,workspaceId:row.workspaceId,sessionId:sid,messageID,
        operationId,operation_id_source:'response_header',...receiptOverrides};
    };
    const desktop={run:async (job,row,{exercise})=>exercise({job,row,signal,save,ws:{id:row.workspaceId},
      readEngine,engineWrite,client:{send:async()=>({result:{value:[team]}})}})};
    const run=()=>runSpecialInteraction(job,row,{config:{clientRoot:root},getDesktop:async()=>desktop,signal,save});
    if (label==='auth rejected before dispatch'){
      await assert.rejects(run(),/auth rejected/);
      assert.equal(reads,0);
      assert.equal(row.turns[0].desktop_submit_state,'not-submitted');
      assert.equal(row.turns[0].submission_http_status,403);
      return;
    }
    await run();
    assert.equal(reads,2);
    assert.deepEqual(row.special.checks.map(check=>check.status),
      label==='child evidence unavailable'?['passed','passed','unverified','passed']:Array(4).fill('passed'));
    if(label==='late exact roles'){
      assert.equal(agentReads,2);
      assert.equal(childReads,2);
    }
    if(label==='child evidence unavailable')assert.ok(row.special.children.some(item=>item.member==='b'&&item.passed));
    const validReceipt=['matched receipt','late exact roles','child evidence unavailable','receipt without response header'].includes(label);
    assert.equal(row.turns[0].submission_http_status,validReceipt?204:undefined);
    assert.equal(row.turns[0].submission_receipt_mismatch,label.startsWith('receipt from')||label.startsWith('receipt for')?true:undefined);
    if (label==='receipt lost after dispatch') assert.equal(row.turns[0].submission_error.code,'WORKSPACE_REQUEST_TIMEOUT');
    if (!receiptOverrides) assert.ok(row.turns[0].submission_error.message);
    assert.ok(Number.isFinite(row.turns[0].engine_user_message_verified_at));
    assert.ok(Number.isFinite(row.turns[0].engine_terminal_verified_at));
    assert.equal(row.turns[0].desktop_submit_state,'settled');
    if(validReceipt&&label!=='receipt without response header'){
      assert.equal(row.turns[0].operationId,operationId);
      assert.equal(row.turns[0].operation_id_source,'response_header');
      assert.equal(row.special.submission.engineMessageObserved,true);
      assert.deepEqual(row.special.missing,[]);
    }else{
      assert.equal(row.turns[0].operationId??null,null);
      assert.ok(row.special.missing.includes('本机引擎提交 operationId'));
    }
  });
});
