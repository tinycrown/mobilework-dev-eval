import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import path from 'node:path';

const webCases=new Set(['OPS-C17','WB-WEB-01','WB-WEB-02']);
const pages=['payment.html','refund.html','release.html','guide.html'];

// Enabled by the Linux coverage bundle only. Existing explicit fixture servers
// take precedence. Planning validates the assets without opening any sockets.
export async function prepareWebFixtures(config,mode,{port=18080}={}) {
  if (!config.webFixtureDir || mode==='probe' || config.webBaseUrl || process.env.MW_EVAL_WEB_BASE_URL ||
      !config.caseIds.some(id=>webCases.has(id))) return null;
  const files=new Map();
  for (const name of pages) {
    const file=path.resolve(config.datasetRoot,config.webFixtureDir,name);
    const data=await readFile(file);
    if (!data.length) throw Error('网页测试文件为空 '+file);
    files.set('/'+name,data);
  }
  const host='127.0.0.1';
  if (mode==='plan') return {url:'http://'+host+':'+port};
  // Serve only preloaded test pages. No filesystem access from request URLs.
  const server=createServer((req,res)=>{
    const page=files.get(req.url.split('?')[0]);
    if (!['GET','HEAD'].includes(req.method)) return res.writeHead(405).end();
    if (!page) return res.writeHead(404).end('Not Found');
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    res.end(page);
  });
  server.listen(port,host);
  try {
    await once(server,'listening');
  } catch (cause) {
    if (cause.code==='EADDRINUSE') throw Error('网页测试端口 '+port+' 已占用。如已有测试页服务，请显式设置 MW_EVAL_WEB_BASE_URL。',{cause});
    throw cause;
  }
  return {
    url:'http://'+host+':'+server.address().port,
    close:()=>new Promise(done=>{server.close(done);server.closeAllConnections();}),
  };
}
