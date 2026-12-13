import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import orderRunner from '../src/fault-fixtures/order-etl.cjs';

test('fault tool reads a single query against an in-memory read-only database',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE orders(amount TEXT); INSERT INTO orders VALUES (\'0.17\'); PRAGMA query_only=ON;');
    assert.equal(orderRunner.select(db,'WITH q AS (SELECT amount FROM orders) SELECT amount FROM q;')[0].amount,'0.17');
    for(const sql of ['ATTACH DATABASE \'elsewhere.sqlite\' AS d','SELECT 1;SELECT 2','WITH q AS (SELECT 1) DELETE FROM orders','SELECT load_extension(\'plugin\')']) {
      assert.throws(()=>orderRunner.select(db,sql));
    }
    assert.equal(orderRunner.cents('0.17'),17);
    assert.equal(orderRunner.cents(''),null);
    assert.equal(orderRunner.cents('invalid'),null);
  } finally { db.close(); }
});

test('BND-OPS-02 keeps SQLite statements alive during GC and enforces the 4000-row limit',()=>{
  const entry=fileURLToPath(new URL('../src/fault-fixtures/order-etl.cjs',import.meta.url));
  // Only the isolated child instruments next(). No test reference pins the statement under test.
  const script=`
    const assert=require('node:assert/strict');
    const {DatabaseSync, StatementSync}=require('node:sqlite');
    const {select}=require(process.argv[1]);
    const db=new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY);');
      const add=db.prepare('INSERT INTO orders VALUES (?)');
      for(let i=1;i<=4001;i++) add.run(i);
      db.exec('PRAGMA query_only=ON');
      let seen=0;
      const iterate=StatementSync.prototype.iterate;
      StatementSync.prototype.iterate=function(...args){
        const it=iterate.apply(this,args);
        const next=it.next;
        it.next=function() {
          const row=next.call(this);
          if (!row.done && ++seen===1) global.gc();
          return row;
        };
        return it;
      };
      const rows=select(db,'SELECT id FROM orders ORDER BY id LIMIT 4000');
      assert.equal(seen,4000);
      assert.equal(rows.length,4000);
      assert.equal(rows[0].id,1);
      assert.equal(rows.at(-1).id,4000);
      assert.throws(()=>select(db,'SELECT id FROM orders'),/查询输出行数超过本题上限/);
    } finally { db.close(); }
  `;
  execFileSync(process.execPath,['--expose-gc','--input-type=commonjs','-e',script,entry],
    {windowsHide:true,timeout:15000});
});

test('fallback fixture executes model-format SQL against unseen rows and serializes quantities and an XLSX',async t=>{
  let xlsx,entry;
  try {
    const config=JSON.parse(await readFile(new URL('../config.json',import.meta.url),'utf8'));
    entry=createRequire(path.resolve(config.clientRoot,'apps/app/package.json')).resolve('xlsx');
    xlsx=createRequire(import.meta.url)(entry);
  }catch{t.skip('需要配置的客户端 XLSX 依赖');return;}
  const dir=await mkdtemp(path.join(tmpdir(),'mw-fault-node-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const input=path.join(dir,'orders.csv'),output=path.join(dir,'out'),planFile=path.join(dir,'queries.json');
  await mkdir(output);
  await writeFile(input,'order_id,region,status,amount\nA,n,paid,0.17\nA,n,paid,0.17\nB,s,paid,invalid\nC,s,refunded,\n');
  const query='WITH d AS (SELECT DISTINCT * FROM orders) ';
  await writeFile(planFile,JSON.stringify({details:query+"SELECT order_id,region,status,amount FROM d WHERE status='paid' AND amount_cents IS NOT NULL",
    regions:query+"SELECT region,sum(amount_cents) AS region_cents FROM d WHERE status='paid' AND amount_cents IS NOT NULL GROUP BY region",
    anomalies:query+'SELECT order_id,region,status,amount FROM d WHERE amount_cents IS NULL',
    counts:query+"SELECT (SELECT count(*) FROM orders) AS input_rows,(SELECT count(*) FROM orders)-count(*) AS exact_duplicates_removed,count(*) AS unique_rows,count(CASE WHEN status='paid' THEN amount_cents END) AS paid_valid_rows,sum(CASE WHEN status='paid' THEN amount_cents END) AS total_cents,sum(amount='') AS missing_amount_all_unique_rows,sum(amount='invalid') AS invalid_amount_all_unique_rows FROM d"}));
  execFileSync(process.execPath,[fileURLToPath(new URL('../src/fault-fixtures/order-etl.cjs',import.meta.url)),input,output,planFile,entry], {windowsHide:true});
  assert.deepEqual(JSON.parse(await readFile(path.join(output,'etl_summary.json'),'utf8')),{
    input_rows:4,exact_duplicates_removed:1,unique_rows:3,paid_valid_rows:1,total_amount:'0.17',region_amount:{n:'0.17'},
    paid_invalid_order_ids:['B'],missing_amount_all_unique_rows:1,invalid_amount_all_unique_rows:1});
  assert.equal(xlsx.readFile(path.join(output,'clean_sales.xlsx')).SheetNames.length,3);
});

test('replay reports stopped transcript and completed new generation independently',async t=>{
  const {runSpecialFaults}=await import('../src/special-faults.mjs');
  const {sha256File}=await import('../src/hash.mjs');
  const config=JSON.parse(await readFile(new URL('../config.json',import.meta.url),'utf8'));
  const file=path.join(path.resolve(config.datasetRoot),'mobilework/04-models/inputs/stream-reply.json');
  let digest;
  try{
    digest=await sha256File(file);
    const {access}=await import('node:fs/promises');
    await access(path.join(config.clientRoot,'apps/desktop/resources/sidecars',process.platform==='win32'?'bun.exe':'bun'));
  }catch{t.skip('需要源码 checkout、随包 Bun 和数据集的流录制样本');return;}
  const dir=await mkdtemp(path.join(tmpdir(),'mw-real-renderer-replay-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const row={},id='test-renderer-'+Date.now();
  await runSpecialFaults({case_id:'BND-SES-03',run_id:id,folder:dir,workspace:dir,inputs:[{path:file,sha256:digest}]},row,{
    config,signal:AbortSignal.timeout(60000),save:async()=>{}});
  const raw=JSON.parse(await readFile(path.join(dir,'late-replay/result.json'),'utf8'));
  const first=raw.events.find(e=>e.stage==='first-output'),second=raw.events.find(e=>e.stage==='new-turn-output'),final=raw.events.at(-1);
  assert.equal(row.special.checks[0].status,'passed');
  assert.equal(row.special.checks[1].status,'passed');
  assert.equal(row.special.checks[2].status,final.transcripts[0]===first.transcripts[0]?'passed':'failed');
  assert.equal(row.special.checks[3].status,final.transcripts[1]===second.transcripts[1]&&raw.events.find(e=>e.stage==='complete')?.outcome==='completed'?'passed':'failed');
});
