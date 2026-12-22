// Bound the whole follow-up separately from the time since real progress.
// A repeated snapshot (including one which briefly regressed) never buys time.
export function settlementBudget({startedAt, timeoutSeconds, idleMs, maxMs, checkingStop=false}) {
  const caseMs=Number.isFinite(timeoutSeconds) ? timeoutSeconds*1000 : 0;
  const configured=Number.isFinite(maxMs) && maxMs>=idleMs ? maxMs :
    Math.max(idleMs,Math.min(600_000,Math.max(2*idleMs,caseMs)));
  const hardDeadline=startedAt+(checkingStop ? Math.min(20_000,configured) : configured);
  let deadline=Math.min(hardDeadline,startedAt+idleMs);
  let peak;
  return {
    hardDeadline,
    get deadline(){return deadline;},
    observe(progress,at) {
      if (!progress || checkingStop || at>=deadline) return false;
      const next=['assistantCount','completedTools','replyChars','lastToolStartedAt'].map(key=>{
        const value=progress[key];
        return Number.isFinite(value) && value>0 ? value : 0;
      });
      if (!peak) {peak=next;return false;}
      if (!next.some((value,i)=>value>peak[i])) return false;
      peak=next.map((value,i)=>Math.max(value,peak[i]));
      const before=deadline;
      deadline=Math.min(hardDeadline,Math.max(before,at+idleMs));
      return deadline>before;
    },
  };
}
