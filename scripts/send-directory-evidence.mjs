import fs from 'node:fs';
import path from 'node:path';
const out=fs.realpathSync(process.argv[2]);
const results=JSON.parse(fs.readFileSync(path.join(out,'results.json'),'utf8'));
const root=path.join(out,'runtime');
const counts=new Map();
const created=new Map();
for(const f of fs.readdirSync(root,{recursive:true}).filter(f=>/^backend--.+\.ndjson$/.test(path.basename(f)))){
  const records=fs.readFileSync(path.join(root,f),'utf8').split('\n').filter(Boolean).map(JSON.parse);
  for(const r of records){
    if(!r.attributes?.directory)continue;
    const physical=path.normalize(r.attributes.directory);
    if(r.message==='created'&&r.service==='session')created.set(r.attributes.id,physical);
    if(r.message!=='creating instance')continue;
    if(!counts.has(physical))counts.set(physical,[]);
    counts.get(physical).push([r.timestamp,r.attributes.directory.includes('\\')?'native':'forward']);
  }
}
for(const r of results.samples){
  const first=created.get(r.post.id);
  if(!first||first!==created.get(r.repeat.id)||!counts.has(first))throw Error('Missing matched backend events');
  r.instances=counts.get(first);
}
fs.writeFileSync(path.join(out,'instances.json'),JSON.stringify(results.samples,null,2));
