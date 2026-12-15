import { setTimeout as sleep } from 'node:timers/promises';
import { evaluateReadOnly } from './lib-cdp.mjs';
import { rendererWorkspaceState } from './dev-turn.mjs';

// A reload command is acknowledged before the old document goes away.
// A stale DOM, an HTTP 200 alone or a valid host lease cannot release this gate.
export function reloadPhase(state) {
  if (!state?.newDocument || !state.loaded) return 'document';
  if (!state.sameRoute || !state.bound || !state.workspaceMatches) return 'workspace';
  if (!state.sameOrigin || !state.connected || !state.tokenPresent || state.routeError) return 'connection';
  if (state.workspaceLoading || state.loading) return 'loading';
  return 'runtime';
}

export function hasRecoveryModel(list) {
  return Array.isArray(list?.connected) && list.connected.includes('mw-auto') &&
    Array.isArray(list.all) && list.all.some(p=>p?.id==='mw-auto' && Boolean(p.models?.auto));
}

export async function reloadAndVerify({client,signal,row,ws,origin,route,sid,verifyBinding,readEngine,
  timeoutMs=35000,pollMs=450,probeRetryMs=1500,beforeTimeoutMs=10000}) {
  const args=[ws.id,ws.path,origin,route,process.platform==='win32',sid].map(v=>JSON.stringify(v)).join(',');
  const inspect='('+rendererWorkspaceState.toString()+')('+args+')';
  const proof=row.reload_readiness={startedAt:Date.now(),phase:'before',ready:false,attempts:0};
  // A previous recovery case may already have lost the connection. Do not reload
  // an unrelated page or destroy the remaining evidence on an unbound renderer.
  let previous;
  const beforeTimeout=AbortSignal.timeout(beforeTimeoutMs);
  const beforeScope=AbortSignal.any([signal,beforeTimeout]);
  try {
    while(!beforeScope.aborted) {
      const {timeOrigin,...view}=await evaluateReadOnly(client,
        '({...'+inspect+',timeOrigin:performance.timeOrigin,loaded:document.readyState==="complete"})',
        {signal:beforeScope,timeoutMs:2500});
      proof.before=view;
      if(!view.sameRoute)break;
      if(Number.isFinite(timeOrigin) && reloadPhase({...view,newDocument:true})==='runtime'){
        previous=timeOrigin;
        break;
      }
      await sleep(pollMs,undefined,{signal:beforeScope});
    }
  } catch(error) {
    signal.throwIfAborted();
    if(!beforeTimeout.aborted)throw error;
  }
  if(previous===undefined) {
    proof.endedAt=Date.now();
    throw Object.assign(Error('刷新前原会话或工作区连接未就绪，未重载页面。'),
      {blocked:true,code:'DESKTOP_RELOAD_UNREADY'});
  }
  const expression='({...'+inspect+',newDocument:performance.timeOrigin!=='+previous+',loaded:document.readyState==="complete"})';
  proof.phase='document';
  proof.reloadAt=Date.now();
  await client.send('Page.reload', {}, {signal});
  const timeout=AbortSignal.timeout(timeoutMs);
  const scope=AbortSignal.any([timeout,signal]);
  const observe=()=>evaluateReadOnly(client,expression,{signal:scope,timeoutMs:2500});
  let nextProbe=0;
  try {
    while(!scope.aborted) {
      proof.attempts++;
      try {
        const view=proof.renderer=await observe();
        const phase=reloadPhase(view);
        if(phase!=='runtime') proof.phase=phase;
        else if(Date.now()>=nextProbe) {
          nextProbe=Date.now()+probeRetryMs;
          proof.phase='binding';
          await verifyBinding(scope);
          proof.phase='model';
          const list=await readEngine('/provider',AbortSignal.any([scope,AbortSignal.timeout(6000)]));
          proof.modelReady=hasRecoveryModel(list);
          if (proof.modelReady) {
            const latest=proof.renderer=await observe();
            proof.phase=reloadPhase(latest);
            if (proof.phase==='runtime') {
              proof.phase='ready';
              proof.ready=true;
              return proof;
            }
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error.code==='DESKTOP_TARGET_CHANGED' || error.code==='CDP_CONNECTION_LOST') throw error;
        proof.lastError=/context.*destroyed|execution context/i.test(error.message) ? 'context-replaced' :
          error.name==='TimeoutError' ? 'timeout' : 'probe-failed';
      }
      await sleep(pollMs,undefined,{signal:scope});
    }
  } catch(error) {
    signal.throwIfAborted();
    if(!timeout.aborted) throw error;
  } finally {
    proof.endedAt=Date.now();
  }
  throw Object.assign(Error('刷新后桌面未就绪（'+proof.phase+'），已停止本题后续操作。'),
    {blocked:true,code:'DESKTOP_RELOAD_UNREADY'});
}
