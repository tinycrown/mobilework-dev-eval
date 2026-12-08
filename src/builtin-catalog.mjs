import { recoveryCases } from './recovery-catalog.mjs';
import { moduleContractCases } from './module-contract.mjs';
import { fullChainCases } from './full-chain.mjs';

export const builtinCases = [...recoveryCases, ...moduleContractCases, ...fullChainCases];
export const builtinCaseIds = new Set(builtinCases.map(row => row.case_id));
if (builtinCaseIds.size !== builtinCases.length) throw Error('内置用例 ID 重复');
