import { existsSync } from 'node:fs';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';

export const platformBinary = name => name + (process.platform === 'win32' ? '.exe' : '');

export function resolveBun(config) {
  if (config?.bunPath) return config.bunPath;
  if (config?.clientRoot) {
    const sidecar = path.join(config.clientRoot, 'apps/desktop/resources/sidecars', platformBinary('bun'));
    if (existsSync(sidecar)) return sidecar;
  }
  return platformBinary('bun');
}

export function pythonCandidates(pythonPath, clientRoot) {
  if (pythonPath) return [pythonPath];
  const list = [];
  if (process.platform === 'win32' && clientRoot) {
    const sidecar = path.join(clientRoot, 'apps/desktop/resources/sidecars/python/python.exe');
    if (existsSync(sidecar)) list.push(sidecar);
  }
  return [...list, ...(process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])];
}

// A source update can precede the workspace install. Only for isolated Bun
// fixtures: use declared local package exports from this exact checkout. Do
// not install dependencies, change the app's tsconfig or mock missing modules.
export async function replayBinding(clientRoot,dir) {
  const app=path.resolve(clientRoot,'apps/app'),config=path.join(app,'tsconfig.json');
  const base={config,env:process.env,sourcePackages:[]};
  const manifest=path.join(app,'package.json');
  if(!existsSync(manifest))return base;
  const pkg=JSON.parse(await readFile(manifest,'utf8'));
  const deps=Object.entries(pkg.dependencies??{}).filter(([name,v])=>
    /^@mobilework\/[\w-]+$/.test(name)&&v==='workspace:*');
  const installed=name=>existsSync(path.join(app,'node_modules',name,'package.json'));
  if(deps.every(([name])=>installed(name)))return base;
  const portable=s=>s.replaceAll('\\','/');
  const paths={'@/*':['./src/*'],'@composer-icons/*':['../desktop/resources/icons/*']};
  for(const [name] of deps){
    const root=path.resolve(clientRoot,'packages',name.split('/')[1]);
    if(!existsSync(path.join(root,'package.json')))continue;
    const local=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
    if(local.name!==name)continue;
    for(const [key,target] of Object.entries(local.exports??{})){
      const file=typeof target==='string'?target:target?.import??target?.default;
      if(typeof file!=='string'||!file.startsWith('./')||file.split('/').includes('..')||
         (key!=='.'&&!key.startsWith('./')))continue;
      paths[name+key.slice(1)]=[portable(path.resolve(root,file))];
    }
    if(!installed(name))base.sourcePackages.push(name);
  }
  if(!base.sourcePackages.length)return base;
  const override=path.join(dir,'tsconfig.replay.json');
  await writeFile(override,JSON.stringify({extends:portable(config),compilerOptions:{baseUrl:portable(app),paths}}));
  return {...base,config:override,env:{...process.env,NODE_PATH:path.join(app,'node_modules')}};
}
