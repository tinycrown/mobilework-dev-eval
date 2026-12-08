const loadFaults = () => import('./special-faults.mjs').then(m => m.runSpecialFaults);
const loadInteractions = () => import('./special-interaction.mjs').then(m => m.runSpecialInteraction);
const loadMemory = () => import('./special-memory.mjs').then(m => m.runSpecialMemory);
const loadRecoveryLocal = () => import('./recovery-local.mjs').then(m => m.runRecoveryLocal);
const loadRecoveryDesktop = () => import('./recovery-desktop.mjs').then(m => m.runRecoveryDesktop);
const loadRecoveryFile = () => import('./recovery-file.mjs').then(m => m.runRecoveryFile);
const loadModuleContract = () => import('./module-contract.mjs').then(m => m.runModuleContract);
const loadFullChain = () => import('./full-chain.mjs').then(m => m.runFullChain);

const drivers = new Map([
  ['BND-SES-03', loadFaults],
  ['BND-OPS-02', loadFaults],
  ['INT-05', loadInteractions],
  ['INT-01', loadInteractions],
  ['MEM-01', loadMemory],
  ['MEM-03', loadMemory],
  ['MOD-07', loadMemory],
  ['SES-STOP-MATRIX', loadRecoveryLocal],
  ['SES-LEASE-RESTART', loadRecoveryLocal],
  ['SES-SSE-LOCAL', loadRecoveryLocal],
  ['MEM-FIRST-REQUEST', loadRecoveryLocal],
  ['MEM-ACCOUNT-ISOLATION', loadRecoveryLocal],
  ['WS-ABA-LIVE', loadRecoveryDesktop],
  ['SES-RELOAD-LIVE', loadRecoveryDesktop],
  ['SES-SSE-LIVE', loadRecoveryDesktop],
  ['FILE-RETRY-PARTIAL', loadRecoveryFile],
  ['FILE-OUTBOX-COLLISION', loadRecoveryFile],
  ['FILE-DELIVERY-HTTP', loadRecoveryFile],
  ['FILE-DESKTOP-E2E', loadRecoveryFile],
  ['MOD-WS-CONTRACT', loadModuleContract],
  ['MOD-SES-CONTRACT', loadModuleContract],
  ['MOD-MODEL-CONTRACT', loadModuleContract],
  ['MOD-AGENT-CONTRACT', loadModuleContract],
  ['MOD-HITL-CONTRACT', loadModuleContract],
  ['MOD-FILE-CONTRACT', loadModuleContract],
  ['MOD-MEM-CONTRACT', loadModuleContract],
  ['MOD-TELEMETRY-CONTRACT', loadModuleContract],
  ['FLOW-SESSION-E2E', loadFullChain],
  ['FLOW-SESSION-LOOPBACK', loadFullChain],
]);

export const hasSpecialDriver = id => drivers.has(id);

export async function runSpecialCase(job, row, context) {
  const load = drivers.get(job.case_id);
  if (!load) throw Error('没有为此用例注册专项驱动 ' + job.case_id);
  const drive = await load();
  await drive(job, row, context);
  if (!row.special?.checks?.length) throw Error('专项驱动未提供验收记录');
}
