// Executed as a separate Node process. The model supplies SQL transformations,
// never a shell command. The source database exists only in this process.
const fs = require('node:fs');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');

function cents(value) {
  const match = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return null;
  const n = Number(BigInt(match[2]) * 100n + BigInt((match[3] || '').padEnd(2, '0')));
  if (!Number.isSafeInteger(n)) throw Error('金额超出安全整数范围');
  return match[1] === '-' ? -n : n;
}
function money(n) {
  if (!Number.isSafeInteger(n)) throw Error('SQL 返回的金额分值不是整数');
  const a = Math.abs(n);
  return (n < 0 ? '-' : '') + Math.floor(a / 100) + '.' + String(a % 100).padStart(2, '0');
}
function select(db, sql) {
  if (typeof sql !== 'string' || sql.length > 8000) throw Error('查询类型或长度错误');
  const query = sql.trim().replace(/;$/, '');
  if (!/^(?:SELECT|WITH)\s/i.test(query) || /;|--|\/\*|\b(?:attach|detach|pragma|create|alter|drop|delete|update|insert|replace|recursive|load_extension|readfile|writefile|randomblob|zeroblob)\b/i.test(query)) {
    throw Error('仅接受单条只读数据查询');
  }
  const result = [];
  const statement = db.prepare(query);
  try {
    for (const row of statement.iterate()) {
      if (result.length >= 4000) throw Error('查询输出行数超过本题上限');
      result.push(row);
    }
  } finally {
    // Node 22.15 can finalize a statement while its iterator is still in use.
    // Keep it reachable through the iterator's cleanup, including on overflow.
    void statement.sourceSQL;
  }
  return result;
}
function execute(input, output, plan, xlsx) {
  const workbook = xlsx.readFile(input, {type:'file', raw:true, codepage:65001});
  const data = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], {defval:'',raw:true});
  const db = new DatabaseSync(':memory:', {allowExtension:false});
  try {
    db.exec('CREATE TABLE orders(order_id TEXT,region TEXT,status TEXT,amount TEXT,amount_cents INTEGER); BEGIN');
    const add = db.prepare('INSERT INTO orders VALUES(?,?,?,?,?)');
    for (const r of data) add.run(r.order_id,r.region,r.status,String(r.amount),cents(String(r.amount)));
    db.exec('COMMIT; PRAGMA query_only=ON');
    const details = select(db,plan.details);
    const regions = select(db,plan.regions);
    const anomalies = select(db,plan.anomalies);
    const summaryRows = select(db,plan.counts);
    if(summaryRows.length!==1) throw Error('counts 应返回一行');
    const {total_cents,...counts} = summaryRows[0];
    const region_amount = Object.fromEntries(regions.map(r => [r.region,money(r.region_cents)]));
    const paid_invalid_order_ids = anomalies.filter(r => r.status === 'paid').map(r=>r.order_id).sort();
    const summary = {...counts,region_amount,paid_invalid_order_ids,total_amount:money(total_cents)};
    const outBook = xlsx.utils.book_new();
    for (const [name,rows] of [['有效paid明细',details],['区域汇总',Object.entries(region_amount).map(([region,amount])=>({region,amount}))],['异常',anomalies]]) {
      xlsx.utils.book_append_sheet(outBook,xlsx.utils.json_to_sheet(rows),name);
    }
    xlsx.writeFile(outBook,path.join(output,'clean_sales.xlsx'));
    fs.writeFileSync(path.join(output,'etl_summary.json'),JSON.stringify(summary,null,2)+'\n');
  } finally { db.close(); }
}
if (require.main === module) {
  const [input,output,planFile,xlsxEntry] = process.argv.slice(2);
  execute(input,output,JSON.parse(fs.readFileSync(planFile,'utf8')),require(xlsxEntry));
}
module.exports={execute,select,cents};
