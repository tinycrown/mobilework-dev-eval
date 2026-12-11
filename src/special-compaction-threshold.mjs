import {createServer} from 'node:http';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

export function fixtureStream(res,model,text,input) {
  const base={id:'qa-local-completion',object:'chat.completion.chunk',created:1,model};
  const usage={prompt_tokens:input,completion_tokens:7,total_tokens:input+7};
  const chunks=[
    {...base,choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]},
    {...base,usage,choices:[{index:0,delta:{},finish_reason:'stop'}]},
    {...base,usage,choices:[]}
  ];
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const item of chunks)res.write('data: '+JSON.stringify(item)+'\n\n');
  res.end('data: [DONE]\n\n');
}

// This loopback provider has no upstream. All observed compaction parts, summaries,
// usage accounting, parent relationships and follow-up messages come from the engine.
export async function verifyAutoCompaction({engine,bun,job,signal}) {
  const folder=path.join(job.folder,'auto-threshold');
  await mkdir(folder,{recursive:true});
  const model={providerID:'qa-controlled',modelID:'qa-threshold'};
  const limit={context:32768,output:2048};
  const data={kind:'controlled-usage',limit,requests:[],lowOk:false,highOk:false};
  const file=path.join(folder,'threshold.json');
  const low='阈值观测 QA_LOW_58306，请确认。', high='阈值观测 QA_HIGH_75836，请确认。';
  const probe='QA_AFTER_WINDOW_62190，请确认。';
  let injected=false,probeStarted=false,summaryMarker;
  const server=createServer(async(req,res)=>{
    try{
      if(req.method!=='POST'||req.url!=='/chat/completions'){res.writeHead(404).end();return;}
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks)),messages=body.messages??[];
      const userText=messages.filter(m=>m.role==='user').map(m=>JSON.stringify(m.content)).join('\n');
      const all=JSON.stringify(messages), highNow=!injected&&userText.includes(high);
      if(highNow)injected=true;
      const ordinal=data.requests.length+1,marker='QA_CONTROLLED_ACK_'+ordinal+'_82639';
      data.requests.push({ordinal,model:body.model,containsHigh:userText.includes(high),probeStarted,
        containsProbe:userText.includes(probe),incomingHasSummary:!!summaryMarker&&all.includes(summaryMarker),marker,
        injectedInput:highNow?32000:100,output:7});
      fixtureStream(res,body.model,marker,highNow?32000:100);
    }catch{if(!res.headersSent)res.writeHead(400);res.end();}
  });
  await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok);});
  let connection;
  try{
    const conf=path.join(folder,'config.json');
    await writeFile(conf,JSON.stringify({model:'qa-controlled/qa-threshold',small_model:'qa-controlled/qa-threshold',
      snapshot:false,enabled_providers:['qa-controlled'],agent:{title:{disable:true},summary:{disable:true}},
      compaction:{auto:true,prune:false,keep_tail:false},
      provider:{'qa-controlled':{npm:'@ai-sdk/openai-compatible',options:{baseURL:'http://127.0.0.1:'+server.address().port,apiKey:'qa-local'},models:{'qa-threshold':{name:'qa-threshold',limit}}}}}));
    const profile=await engine.engineProfile({MW_EVAL_BUN:bun,MW_EVAL_ENGINE_CONFIG:conf});
    connection=await engine.connect(profile,job,folder);
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
    const api=(route,body)=>connection.api(route,body,timeout);
    const sess=await api('/session',{title:'QA auto-window',permission:[{permission:'*',pattern:'*',action:'deny'}]});
    data.sessionId=sess.id;const route='/session/'+sess.id+'/message';
    const ask=text=>api(route,{model,tools:{'*':false},parts:[{type:'text',text}]});
    await ask(low);const lowHistory=await api(route);
    const lowUser=lowHistory.find(m=>m.info.role==='user'&&m.parts.some(p=>p.text===low));
    const lowReply=lowHistory.find(m=>m.info.role==='assistant'&&m.info.parentID===lowUser?.info.id&&m.info.time?.completed);
    data.low={user:lowUser?.info.id,assistant:lowReply?.info.id,tokens:lowReply?.info.tokens};
    data.lowOk=lowReply?.info.tokens?.input===100&&!lowHistory.some(m=>m.parts.some(p=>p.type==='compaction'));
    await ask(high);let history,control,summary;
    for(let i=0;i<40;i++){
      history=await api(route);
      control=history.find(m=>m.parts.some(p=>p.type==='compaction'&&p.auto===true));
      summary=control&&history.find(m=>m.info.role==='assistant'&&m.info.parentID===control.info.id&&m.info.summary&&m.info.time?.completed);
      if(summary)break;await sleep(200,undefined,{signal:timeout});
    }
    const highUser=history.find(m=>m.info.role==='user'&&m.parts.some(p=>p.text===high));
    const highReply=history.find(m=>m.info.role==='assistant'&&m.info.parentID===highUser?.info.id&&m.info.tokens?.input===32000);
    summaryMarker=summary?.parts.find(p=>p.type==='text'&&p.text.includes('QA_CONTROLLED_ACK_'))?.text.trim();
    data.high={user:highUser?.info.id,assistant:highReply?.info.id,tokens:highReply?.info.tokens,
      auto:!!control,controlId:control?.info.id,partId:control?.parts.find(p=>p.type==='compaction')?.id,
      summaryId:summary?.info.id,summaryParent:summary?.info.parentID,summaryMarker};
    if(summaryMarker){
      probeStarted=true;await ask(probe);
      const finalHistory=await api(route);
      const user=finalHistory.find(m=>m.info.role==='user'&&m.parts.some(p=>p.text===probe));
      const answer=finalHistory.find(m=>m.info.role==='assistant'&&m.info.parentID===user?.info.id&&m.info.time?.completed);
      data.continuation={user:user?.info.id,assistant:answer?.info.id,
        usedSummary:data.requests.some(r=>r.probeStarted&&r.containsProbe&&r.incomingHasSummary)};
      data.highOk=!!(highReply&&control&&summary&&user&&answer&&data.continuation.usedSummary);
    }
  }catch(e){if(signal.aborted)throw e;data.error=String(e.message).slice(0,500);}
  finally{await Promise.allSettled([Promise.resolve().then(()=>connection?.close()),new Promise(ok=>{server.closeAllConnections();server.close(ok);})]);await writeFile(file,JSON.stringify(data,null,2));}
  return data;
}
