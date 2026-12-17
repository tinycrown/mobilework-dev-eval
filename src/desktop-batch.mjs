// Run the workspace switch first within the recovery group. Both reload cases
// can invalidate the page. Keep all ordinary jobs in their original order.
const recovery = ['WS-ABA-LIVE','SES-RELOAD-LIVE','SES-SSE-LIVE'];
export function orderDesktopJobs(jobs) {
  return [...jobs].sort((a,b)=>recovery.indexOf(a.case_id)-recovery.indexOf(b.case_id));
}

export function connectionFailure(row) {
  const code = row.error?.code;
  if (code==='DESKTOP_RELOAD_UNREADY') return 'reload-' + (row.reload_readiness?.phase ?? 'unknown');
  if (code==='CDP_CONNECT_TIMEOUT' && row.error?.connectionPhase==='renderer-probe' && !row.turns?.length) {
    return 'renderer-probe-timeout';
  }
  if (code!=='DESKTOP_WORKSPACE_ROUTE_UNREADY' || row.turns?.length) return null;
  const s = row.renderer_workspace;
  if (!s) return code;
  if (!s.connected || !s.tokenPresent || !s.sameOrigin) return 'renderer-disconnected';
  if (!s.workspaceMatches || !s.bound || s.routeError) return 'workspace-binding';
  return 'workspace-loading';
}

export function trackDesktopFailures() {
  let previous;
  return row => {
    const reason=connectionFailure(row);
    // An API-only case cannot prove the renderer has recovered.
    if (!reason) {
      if (row.renderer_workspace?.ready || row.reload_readiness?.ready ||
          row.desktop_stages?.some(stage=>stage.name==='renderer-workspace' && stage.status==='completed')) previous=null;
      return;
    }
    const caseIds=previous?.reason===reason ? [previous.id,row.case_id] : [row.case_id];
    previous={reason,id:row.case_id};
    if (caseIds.length===2) return {reason,caseIds,cancelledBeforeStart:0};
  };
}
