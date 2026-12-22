import assert from 'node:assert/strict';
import test from 'node:test';
import {settlementBudget} from '../src/settlement-budget.mjs';
import {turnProgressFingerprint} from '../src/dev-observation.mjs';

test('OPS-C07 default 420s case: progress at the 180s boundary keeps the same turn observable until completion',()=>{
  const start=Date.parse('2026-12-22T15:57:39.130+08:00');
  const budget=settlementBudget({startedAt:start,timeoutSeconds:420,idleMs:180000});
  assert.equal(budget.hardDeadline-start,420000);
  assert.equal(budget.deadline-start,180000);
  const advance=(clock,assistantCount,completedTools)=>budget.observe({assistantCount,completedTools},
    Date.parse('2026-12-22T'+clock+'+08:00'));
  assert.equal(advance('15:57:40.000',7,6),false);
  assert.equal(advance('15:57:56.506',7,7),true);
  assert.equal(advance('15:58:16.645',8,8),true);
  assert.equal(advance('15:59:28.066',9,9),true);
  assert.equal(advance('16:00:21.354',11,11),true);
  assert.equal(advance('16:00:33.860',12,11),true);
  assert.ok(budget.deadline>Date.parse('2026-12-22T16:01:08.185+08:00'));
});

test('no extension for flat, regressing or alternating observations, no resurrection after expiry',()=>{
  const b=settlementBudget({startedAt:0,timeoutSeconds:420,idleMs:180000});
  const p={assistantCount:5,completedTools:4,replyChars:100};
  assert.equal(b.observe(p,50),false);
  assert.equal(b.observe({...p,completedTools:3,replyChars:101},90000),true);
  assert.equal(b.observe(p,150000),false);
  assert.equal(b.observe({...p,replyChars:101},250000),false);
  assert.equal(b.deadline,270000);
  assert.equal(b.observe({completedTools:8},270001),false);
  assert.equal(b.deadline,270000);
});

test('only new tool starts belonging to the current user message advance the deadline',()=>{
  const b=settlementBudget({startedAt:0,timeoutSeconds:180,idleMs:180000});
  const tool=(parentID,start)=>({info:{sessionID:'ses_a',parentID,role:'assistant'},
    parts:[{type:'tool',state:{status:'running',time:{start}}}]});
  const progress=(own,other)=>turnProgressFingerprint([tool('msg_a',own),tool('msg_b',other)],{sessionId:'ses_a',messageID:'msg_a'});
  assert.equal(b.observe(progress(1,1),1),false);
  assert.equal(b.observe(progress(1,3000),3000),false);
  assert.equal(b.observe(progress(5000,3000),5000),true);
  assert.equal(b.deadline,185000);
});

test('continuous progress stays bounded; explicit limits, idle waits and 20s stop guard stay independent',()=>{
  for(const [options,limit] of [[{},600000],[{maxMs:240000},240000],[{checkingStop:true},20000]]){
    const b=settlementBudget({startedAt:0,timeoutSeconds:1800,idleMs:180000,...options});
    assert.equal(b.deadline,Math.min(180000,limit));
    for(let at=0;at<=700000;at+=10000)b.observe({completedTools:at},at);
    assert.equal(b.deadline,limit);
  }
});
