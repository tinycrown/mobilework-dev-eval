import path from 'node:path';
import {readFile,readdir,writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {recentRegressions} from '../src/recent-regressions.mjs';

const input={type:'string',multiple:true};
const {values:v}=parseArgs({options:{run:input,send:input,readback:input,evidence:input,
  limits:{type:'string'},out:{type:'string'},help:{type:'boolean'}}});
if(v.help||!(v.run||v.send||v.readback||v.evidence)){
  console.log('node scripts/check-recent.mjs [--run run.json] [--send breakdown.json] [--readback summary.json] [--evidence 证据目录] [--limits limits.json] [--out report.json]');
  if(!v.help)process.exitCode=2;
}else{
  const read=async file=>(await readFile(file,'utf8')).replace(/^\uFEFF/,'');
  const json=async file=>JSON.parse(await read(file));
  const check=recentRegressions();
  for(const kind of ['run','send','readback']){
    for(const file of v[kind]??[])check[kind](await json(file),path.basename(path.dirname(path.resolve(file)))+'/'+path.basename(file));
  }
  for(const dir of v.evidence??[]){
    // The lab exports numeric measures and plain identifiers, not general CSV.
    // Reject quoted fields or shifted columns rather than silently coercing them.
    const files=await readdir(dir);
    for(const [prefix,kind] of [['09-','lifecycle'],['15-','provider'],['17-','tools']]){
      const names=files.filter(n=>n.startsWith(prefix)&&n.endsWith('.csv'));
      if(!names.length)continue;
      if(names.length!==1)throw Error('专项证据重复 '+prefix);
      const [header,...lines]=(await read(path.join(dir,names[0]))).trimEnd().split(/\r?\n/);
      const keys=header.split(',');
      if(new Set(keys).size!==keys.length||!keys.every(k=>/^\w+$/.test(k)))throw Error('专项表头无效 '+prefix);
      const rows=lines.map(line=>{
        const parts=line.split(',');
        if(parts.length!==keys.length||line.includes('"'))throw Error('专项表格列不匹配 '+prefix);
        return Object.fromEntries(parts.map((s,i)=>[keys[i],i===0?s:s.trim()===''?null:Number(s)]));
      });
      check[kind](rows,names[0]);
    }
  }
  const limits=v.limits?await json(v.limits):{};
  const issues=check.report(limits);
  const result={schema:1,limits,issues};
  const output=JSON.stringify(result,null,2)+'\n';
  if(v.out){
    await writeFile(v.out,output,{flag:'wx'});
    for(const r of issues)console.log(r.id,r.status,r.complete+'/'+r.samples.length);
  }else process.stdout.write(output);
  if(issues.some(x=>x.status==='exceeded'))process.exitCode=1;
  else if(issues.some(x=>limits[x.id]&&x.status!=='within-budget'))process.exitCode=2;
}
