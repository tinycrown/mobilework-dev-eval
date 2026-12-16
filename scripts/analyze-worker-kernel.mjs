import {decodeKernel,kernelLines} from '../src/worker-kernel-analysis.mjs';
import path from 'node:path';
const args=process.argv.slice(2);
if(!args[0]||args[0].startsWith('-')||args.slice(1).some(v=>v!=='--local-topology'))throw Error('请指定本地批次目录。');
const result=await decodeKernel(path.resolve(args[0]),null,{useLocalTopology:args.includes('--local-topology')});
console.log(kernelLines(result).join('\n'));
if(result.status!=='captured')process.exitCode=2;
