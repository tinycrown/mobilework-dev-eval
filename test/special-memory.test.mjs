import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreLedger, selectTarget } from '../src/special-memory.mjs';

test('ledger retains wrong, missing and old values as separate field evidence',()=>{
  const expected={version:'v3',budget:17,order:['a','b'],receipt:'OK'};
  const rows=scoreLedger('{"version":"v2","budget":"17","order":["b","a"]}',expected);
  assert.deepEqual(rows.map(r=>r.status),['wrong','wrong','correct','missing']);
});
test('model prose cannot pass ledger checks by quoting expected values',()=>{
  const expected={number:17};
  assert.equal(scoreLedger('The number is 17',expected)[0].status,'missing');
  assert.equal(scoreLedger('```json\n{"number":17}\n```',expected)[0].status,'correct');
});

test('target audit excludes auxiliary calls, foreign owners and uncorrelated loose text matches',()=>{
  const turn={sessionId:'ses_qa',messageID:'msg_qa'};
  const base={phase:'target',httpStatus:200,targetQuestionIncluded:true,exactTargetQuestion:true};
  const good={...base,sessionHeader:turn.sessionId,userMessageHeader:turn.messageID};
  const later={...base};
  assert.deepEqual(selectTarget([{...base,phase:'curation'},{...base,sessionHeader:'ses_other'},
    {...base,userMessageHeader:'msg_other'},{...base,targetQuestionIncluded:false},
    {...base,exactTargetQuestion:false},good,later],'target',turn),[good,later]);
});
