import { summarizeSocketOccupancy } from './socket-lifecycle.mjs';

// Serialized by CDP. Keep this observer self-contained and never return an endpoint
// (the registry also contains credentials). Other origin labels are snapshot-local.
export function readRegistry(observedOrigin) {
  const route = (window.__mobilework ?? window.__openwork)?.slice('route');
  const byOrigin = Number.isInteger(this.maxUnselectedWorkspaceSyncs);
  if (byOrigin === Number.isInteger(this.maxIdleRetainedWorkspaceSyncs))
    throw Error('Unknown or ambiguous workspace sync budget');
  const cap = byOrigin ? this.maxUnselectedWorkspaceSyncs : this.maxIdleRetainedWorkspaceSyncs;
  const origins = new Map(), groups = new Map();
  function originGroup(baseUrl) {
    if (!baseUrl) return null;
    let key;
    try { key = new URL(baseUrl).origin; }
    catch { key = baseUrl.trim().replace(/\/+$/, ''); }
    if (key === observedOrigin) return 'observed';
    if (!origins.has(key)) origins.set(key,'origin-'+(origins.size+1));
    return origins.get(key);
  }
  const entries = [...this.syncs.values()].map(entry => {
    const { workspaceId, serverWorkspaceId, baseUrl } = entry.input;
    const origin = originGroup(baseUrl);
    const tracked = [...entry.trackedSessionRefs];
    const retained = [...entry.retainedSessionTimers.keys()];
    const hitl = [...entry.hitlSessionReleases.keys()];
    const ids = new Set([...tracked.map(([id]) => id), ...retained, ...hitl]);
    const pending = new Set([...ids].filter(id => this.hasUnansweredHitl(workspaceId, id)));
    const current = entry.business.current === entry;
    const recovering = entry.business.recovery?.recovering?.size ?? 0;
    const transportSuspendedForBudget = !!entry.transportSuspendedForBudget;
    const candidate = current && !entry.business.disposed && !entry.disposed &&
      !transportSuspendedForBudget && entry.refs <= 0;
    const idleCandidate = candidate && !tracked.length && retained.length > 0 && (!byOrigin || !recovering);
    // Mirror unselectedEvictionPriority. A pending HITL is suspendable only
    // when *every* tracked session is waiting. In-flight recovery always wins.
    const budgetCandidate = byOrigin ? candidate : idleCandidate;
    const priority = !budgetCandidate ? null : !byOrigin ? 0
      : recovering || tracked.some(([id])=>!pending.has(id)) ? 2 : tracked.length ? 1 : 0;
    const key = byOrigin ? origin : 'global';
    if (!groups.has(key)) groups.set(key,{origin:key,candidates:0,protected:0,suspended:[]});
    const group = groups.get(key);
    if (budgetCandidate) group.candidates++;
    if (priority === 2) group.protected++;
    if (transportSuspendedForBudget && current && !entry.business.disposed) group.suspended.push(workspaceId);
    return {workspaceId, serverWorkspaceId, refs:entry.refs, tracked, retained, hitl, pending:[...pending],
      disposed:entry.business.disposed, current, transportDisposed:!!entry.disposed,
      transportSuspendedForBudget, recovering, origin, observedService:observedOrigin ? origin==='observed' : null,
      idleCandidate, budgetCandidate, priority};
  });
  const budget = {policy:byOrigin?'per-origin-soft':'idle-retained', groups:[...groups.values()].map(g=>({
    ...g, excess:Math.max(0,g.candidates-cap), protectedOverage:Math.max(0,g.protected-cap),
  }))};
  return {ms:Date.now(), tickMs:performance.now(), selected:route?.selectedWorkspaceId,
    cap, budget, entries};
}

// Resolve only exact loaded statements. Reject changed/ambiguous source instead of moving
// a logpoint into an adjacent branch. Fields are primitive IDs and counters only.
export const registryPath = '/src/react-app/domains/session/sync/sync-registry.ts';
export const retentionPath = '/src/react-app/kernel/system-notification-session-retention.ts';
const probes = [
  [registryPath,'workspace+','business.refs++;','input.workspaceId,null,business.refs'],
  [registryPath,'workspace-','business.refs--;','business.current?.input.workspaceId,null,business.refs'],
  [registryPath,'track+','entry.trackedSessionRefs.set(normalized,','entry.input.workspaceId,normalized,entry.trackedSessionRefs.get(normalized) ?? 0'],
  [registryPath,'track-','const current = entry2.trackedSessionRefs.get(normalized)','entry2.input.workspaceId,normalized,entry2.trackedSessionRefs.get(normalized)'],
  [registryPath,'retain','business.retainedSessionTimers.set(sessionId,','entry.input.workspaceId,sessionId,ttlMs'],
  [registryPath,'clear','entry.trackedSessionRefs.delete(sessionId)','entry.input.workspaceId,sessionId,null'],
  [registryPath,'dispose','entry.business.disposed = true','entry.input.workspaceId,null,entry.refs'],
  [retentionPath,'notification-acquire','held.set(key,','session.workspaceId,session.sessionId,null'],
  [retentionPath,'notification-delay','entry.releaseTimer = schedule(','entry.workspaceId,entry.sessionId,releaseDelayMs'],
  [retentionPath,'notification-resume','cancel(existing.releaseTimer)','existing.workspaceId,existing.sessionId,null'],
  [retentionPath,'notification-release','entry.release();','entry.workspaceId,entry.sessionId,null'],
];
const legacyBudget = [[registryPath,'evict-check','const excess = idleRetained.length','null,null,idleRetained.length']];
const originBudget = [
  // One check per origin; use a member workspace as anchor, not a raw URL.
  [registryPath,'evict-check','const excess = candidates.length','candidates[0].entry.input.workspaceId,null,candidates.length'],
  [registryPath,'budget-suspend','entry.transportSuspendedForBudget = true;','entry.input.workspaceId,null,entry.refs'],
  [registryPath,'transport-start','entry.dispose = start(entry);','entry.input.workspaceId,null,entry.needsReconnectReconcile ? 1 : 0'],
];
const eventKinds = new Set([...probes,...legacyBudget,...originBudget].map(([,name])=>name));

export async function attachReferenceProbes(page, scripts, tag) {
  const installed = [];
  for (const file of [registryPath, retentionPath]) {
    const matches = scripts.filter(p => new URL(p.url).pathname === file);
    if (matches.length !== 1) throw Error('Expected one active module: '+file);
    const {scriptId} = matches[0];
    const {scriptSource} = await page.send('Debugger.getScriptSource',{scriptId});
    const lines = scriptSource.split('\n');
    const {locations} = await page.send('Debugger.getPossibleBreakpoints',
      {start:{scriptId,lineNumber:0,columnNumber:0}});
    const modern = lines.some(s=>s.trimStart().startsWith(originBudget[0][2]));
    if (modern && lines.some(s=>s.trimStart().startsWith(legacyBudget[0][2])))
      throw Error('Ambiguous registry budget markers');
    for (const [module, name, needle, fields] of [...probes,...(modern?originBudget:legacyBudget)]) {
      if (module !== file) continue;
      const index = lines.findIndex(s => s.trimStart().startsWith(needle));
      const location = locations.find(l => l.lineNumber === index);
      if (!location || lines.slice(index+1).some(s => s.trimStart().startsWith(needle)))
        throw Error('No unique breakable statement: '+name);
      const condition = '(()=>{try{console.debug('+JSON.stringify(tag)+','+JSON.stringify(name)+
        ',Date.now(),'+fields+')}catch{}return false})()';
      const {actualLocation} = await page.send('Debugger.setBreakpoint',{location,condition});
      if (actualLocation.lineNumber !== index) throw Error('Moved logpoint: '+name);
      installed.push({name,line:index+1});
    }
  }
  return installed;
}

export function parseReferenceEvent(p, tag) {
  if (p.type !== 'debug' || p.args?.[0]?.value !== tag) return;
  const [,kind,ms,workspaceId,sessionId,value] = p.args.map(a => a.value);
  if (!eventKinds.has(kind) || !Number.isFinite(ms) ||
      (workspaceId != null && !/^ws_[\w-]{1,96}$/.test(workspaceId)) ||
      (sessionId != null && !/^ses_[\w-]{1,96}$/.test(sessionId))) return;
  const callers = [];
  for (const f of p.stackTrace?.callFrames ?? []) {
    const file = f.url?.match(/\/([\w-]+\.tsx?)(?:\?|$)/)?.[1];
    if (file) callers.push(file+':'+(f.lineNumber+1));
  }
  return {kind,ms,workspaceId,sessionId,value:Number.isFinite(value)?value:null,callers};
}

// Use the *same session* and require matching observed counters. A timer alone is
// not a reference; an unobserved caller or a different count stays unattributed.
export function describeRefs(snapshot, events) {
  return snapshot.entries.map(e => {
    const sessions = e.tracked.map(([sessionId,count]) => {
      let balance = 0, notification = false, delayAt = null, acquiredAt = null;
      for (const event of events) {
        if (event.ms > snapshot.ms || event.workspaceId !== e.workspaceId) continue;
        if (event.kind === 'dispose' || (event.kind === 'clear' && event.sessionId === sessionId)) {
          balance = 0; notification = false; acquiredAt = delayAt = null;
          continue;
        }
        if (event.sessionId !== sessionId) continue;
        const fromNotification = event.callers.some(f=>f.startsWith('system-notification-session-retention.ts:'));
        if (event.kind === 'track+') {
          if (event.value === 0) {balance=0; notification=false; delayAt=acquiredAt=null;}
          balance++;
          if (fromNotification) {notification=true; acquiredAt=event.ms;}
        } else if (event.kind === 'track-') {
          balance--;
          if (fromNotification || event.value === 1) {notification=false; delayAt=acquiredAt=null;}
        } else if (event.kind === 'notification-delay') delayAt=event.ms;
        else if (event.kind === 'notification-resume') delayAt=null;
        else if (event.kind === 'notification-release') notification=false;
      }
      const held = notification && balance === count && count > 0;
      return {sessionId,count,notification:held,delayAt:held?delayAt:null,acquiredAt:held?acquiredAt:null};
    });
    const total = sessions.reduce((n,s)=>n+s.count,0);
    const businessReason = !e.current || e.disposed ? 'inactive'
      : e.refs > 0 ? 'workspace-reference'
      : e.recovering > 0 ? 'recovering'
      : e.priority !== 2 && (e.pending.length || (snapshot.budget?.policy !== 'per-origin-soft' && e.hitl.length)) ? 'hitl-present'
      : total === 1 && sessions[0].notification ? 'system-notification'
      : total > 0 ? 'other-or-unknown-track'
      : e.retained.length ? 'idle-retained' : 'unattributed';
    const reason = !e.current || e.disposed ? 'inactive'
      : e.transportSuspendedForBudget ? 'budget-suspended'
      : e.transportDisposed ? 'transport-inactive' : businessReason;
    return {...e,sessions,businessReason,reason};
  });
}

// A workspace may have a very different socket lifetime from its UI reference.
// Never use Page events to infer SOCKET_IN_USE:e or substitute an adjacent session.
export function joinSocketRefs(snapshot, events, records, clock, originTick) {
  const tick = originTick ?? snapshot.ms/1000 - (clock.wallTime-clock.timestamp);
  if (!Number.isFinite(tick)) throw Error('Missing CDP clock synchronization');
  const occupancy = summarizeSocketOccupancy(records,tick);
  const entries = describeRefs(snapshot, events);
  const sockets = [...occupancy.holders,...occupancy.unknownRelease].filter(s=>s.isSse).map(s=>{
    const matches = s.workspaceId ? entries.filter(e =>
      e.observedService !== false && (e.serverWorkspaceId || e.workspaceId) === s.workspaceId) : [];
    return {...s, registry:matches.length===1?matches[0]:null};
  });
  return {ms:snapshot.ms,selected:snapshot.selected,cap:snapshot.cap,budget:snapshot.budget,
    idleCandidates:entries.filter(e=>e.idleCandidate &&
      (snapshot.budget?.policy !== 'per-origin-soft' || e.observedService !== false)).length, tick, dataLoss:occupancy.dataLoss,
    confirmed:occupancy.holders.filter(s=>s.isSse && s.status==='confirmed').length,
    ambiguous:occupancy.ambiguous.filter(s=>s.isSse), sockets};
}
