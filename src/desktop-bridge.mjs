import {cleanText} from './storage.mjs';

// Serialized into the renderer. Never retry an implementation failure using
// a different method, and never serialize an arbitrary IPC error payload.
async function invokeBridge(method, redact) {
  for (;;) {
    try {
      return await window.__MOBILEWORK_ELECTRON__.invokeDesktop(method);
    } catch (error) {
      const text=[error?.diagnosticMessage,error?.message,typeof error==='string'?error:null]
        .find(value=>typeof value==='string' && value.trim())?.trim() ?? '';
      if (method==='mobileworkServerInfo' &&
          /^(?:Error:\s*)?Electron desktop bridge method is not implemented(?: yet)?:\s*mobileworkServerInfo$/i.test(text)) {
        method='openworkServerInfo';
        continue;
      }
      const detail=[error?.code,error?.causeCode,text]
        .filter(v=>(typeof v==='string' && v) || typeof v==='number').join(': ');
      throw new Error('desktop bridge '+method+' failed: '+(redact(detail).slice(0,300) || 'IPC error'));
    }
  }
}

function bridgeExpression(method, select, args) {
  // Run the projection in the page so the full server info never crosses CDP.
  return '(async()=>{const info=await ('+invokeBridge+')('+JSON.stringify(method)+',('+cleanText+'));'+
    'return ('+select+')(info,...'+JSON.stringify(args)+')})()';
}

export const serverInfoExpression=(select,...args)=>bridgeExpression('mobileworkServerInfo',select,args);
export const buildProbe=bridgeExpression('appBuildInfo',b=>b && ({
  version:b.version,productVersion:b.productVersion,gitSha:b.gitSha,devMode:b.mobileworkDevMode??b.openworkDevMode,
}),[]);
export const serverProbe=serverInfoExpression(b=>b && ({
  running:b.running,baseUrl:b.baseUrl,token:b.ownerToken||b.clientToken,hostToken:b.hostToken,
  registryEpoch:b.lease?.registryEpoch,serverInstanceId:b.serverInstanceId,identity:b.identity,
}));
