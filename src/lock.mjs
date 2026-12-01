import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

export async function lockClient(endpoint) {
  const port = new URL(endpoint).port;
  const name = 'mobilework-dev-eval-' + createHash('sha256').update('loopback:' + port).digest('hex').slice(0,20);
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name :
    process.platform === 'linux' ? '\0' + name : path.join(tmpdir(),name+'.sock');
  const server = createServer(socket => socket.destroy());
  await new Promise((resolve,reject) => {
    server.once('error',e => reject(e.code === 'EADDRINUSE' ? Error('另一个测试项目正在使用此 dev 客户端') : e));
    server.listen(address, resolve);
  });
  return () => new Promise(resolve => server.close(resolve));
}
