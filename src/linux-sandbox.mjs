import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createConnection } from 'node:net';

const exec = promisify(execFile);
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function linuxSandboxTarget(env, arch) {
  const mode = env.MOBILEWORK_ENV?.trim().toLowerCase() || 'prod';
  const edition = env.MOBILEWORK_SANDBOX_EDITION?.trim().toLowerCase() || 'public';
  if (!['prod','uat'].includes(mode)) throw Error('Linux 桌面自测环境仅支持 prod 或 uat');
  if (!['public','enterprise'].includes(edition)) throw Error('未知沙箱发行版');
  if (!['x64','arm64'].includes(arch)) throw Error('此版本没有适用于 ' + arch + ' 的 Linux 沙箱包');
  const enterprise = edition === 'enterprise';
  const uat = mode === 'uat';
  const service = 'MobileWorkSandbox' + (enterprise ? 'Enterprise' : '') + (uat ? 'Uat' : '') + '.service';
  const port = 34261 + (enterprise ? 2 : 0) + (uat ? 1 : 0);
  if (env.MOBILE_CODER_SANDBOX_PORT != null && env.MOBILE_CODER_SANDBOX_PORT !== String(port))
    throw Error('自定义 MOBILE_CODER_SANDBOX_PORT 与 '+service+' 默认端口 '+port+' 不符，请先核对部署配置。');
  return {mode,edition,service,port,arch};
}

function listening(port) {
  return new Promise(resolve => {
    const socket = createConnection({host:'127.0.0.1',port});
    const finish = ok => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1500, () => finish(false));
  });
}

// Only inspect systemd and the local listener. Never run an installer or change services.
export async function checkLinuxSandbox(root, env, { arch=process.arch, run=exec, probe=listening }={}) {
  const target = linuxSandboxTarget(env,arch);
  const {mode,edition,service,port} = target;
  const label = 'Linux '+arch+' / '+mode+' / '+service+' / 127.0.0.1:'+port;
  const inspect = 'systemctl status '+service+' --no-pager\njournalctl -u '+service+' -n 60 --no-pager';
  let stdout;
  try {
    ({stdout} = await run('systemctl',['show',service,'--property=LoadState,ActiveState','--no-pager'],
      {timeout:4500, maxBuffer:16384,env:{...env,LC_ALL:'C'}}));
  } catch (error) {
    if (/^LoadState=not-found$/m.test(error.stdout??'')) stdout=error.stdout;
    else throw Error(label+' 无法查询 systemd（'+(error.code==='ENOENT'?'找不到 systemctl':'检查 systemd 是否运行及当前用户权限')+'）。未判为未安装。\n'+inspect);
  }
  const load = /^LoadState=([^\s]+)$/m.exec(stdout)?.[1];
  const active = /^ActiveState=([^\s]+)$/m.exec(stdout)?.[1];
  if (load==='not-found') {
    const instructions = edition==='enterprise' ? '请管理员提供匹配的企业版安装包。' :
      ['首次安装需管理员授权，安装会注册系统服务和系统级 preload。请先关闭客户端并确认安装包来源。',
       'cd '+quote(root),
       'MOBILEWORK_ENV='+mode+' MOBILEWORK_SANDBOX_EDITION='+edition+' node apps/desktop/scripts/prepare-mobile-coder-sandbox.mjs &&',
       'sudo sh apps/desktop/resources/mobile-coder-sandbox/linux-'+arch+'/setup.sh',
       'systemctl is-active '+service].join('\n');
    throw Error(label+' 未安装。启动已停止。\n'+instructions);
  }
  if (load!=='loaded' || active!=='active') {
    const hint = load==='loaded' && active==='inactive' ? '\n确认后可由管理员启动服务：sudo systemctl start '+service : '';
    throw Error(label+' 未就绪（'+(load||'unknown')+' / '+(active||'unknown')+'）\n'+inspect+hint);
  }
  if (!await probe(port)) throw Error(label+' 服务已启动，但本机端口不可连接。请检查端口及服务日志。\n'+inspect);
  return target;
}
