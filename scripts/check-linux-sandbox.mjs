import path from 'node:path';
import {checkLinuxSandbox} from '../src/linux-sandbox.mjs';
import {loadConfig} from '../src/config.mjs';

try {
  if (process.platform!=='linux') throw Error('此预检仅适用于 Linux。');
  const root=process.argv[2]?path.resolve(process.argv[2]):(await loadConfig()).clientRoot;
  const result=await checkLinuxSandbox(root,process.env);
  console.log(result.mode+' '+result.service+' 已运行，本机端口 '+result.port+' 可连接。');
} catch(error) {
  console.error(error.message);
  process.exitCode=1;
}
