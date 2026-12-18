// Owner and runtime binding checks belong to the caller. A health response is
// only valid for this origin and the requested provider.
export async function probeProxyHealth(origin, provider, signal) {
  const response = await fetch(origin+'/p/health', { redirect:'error', signal });
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{});
    return {status:response.status,ok:false,available:false};
  }
  const health = await response.json();
  return {status:response.status,ok:true,available:health?.ok===true &&
    Array.isArray(health.providers) && health.providers.includes(provider)};
}
