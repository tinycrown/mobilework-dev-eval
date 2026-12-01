import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.mjs';
import { runCampaign } from './campaign.mjs';

try {
  const {values}=parseArgs({options:{
    config:{type:'string'},output:{type:'string'},case:{type:'string',multiple:true},
    plan:{type:'boolean'},probe:{type:'boolean'},help:{type:'boolean'}
  }});
  if(values.help) {
    console.log('node src/main.mjs [--config <文件>] [--output <记录目录>] [--case SES-02,INT-02] [--plan | --probe]');
  } else {
    if(values.plan && values.probe)throw Error('--plan 与 --probe 只能选一个');
    const overrides={};
    if(values.output)overrides.outputDir=path.resolve(values.output);
    if(values.case)overrides.caseIds=values.case.flatMap(v=>v.split(',')).map(v=>v.trim());
    const config=await loadConfig(values.config,overrides);
    const actor=new AbortController();
    const cancel=()=>actor.abort(Error('用户中断测试'));
    process.once('SIGINT',cancel);
    process.once('SIGTERM',cancel);
    try{
      const res=await runCampaign(config,{mode:values.plan?'plan':values.probe?'probe':'run',signal:actor.signal});
      process.exitCode=res.exitCode;
    } finally {
      process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);
    }
  }
} catch(error) {console.error(error.message);process.exitCode=1;}
