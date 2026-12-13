// OPS-C03 permits omitting the distractor statistics. Only bind explicit
// totals to the attachment, never infer them from an incident or a sample row.
const subject = /(?:长上下文附件|压力(?:测试|回归)?附件|干扰附件|附件|压力回归记录|回归样本|模拟附件样本|合成对账样本|干扰样本)/gu;
const introduction = /^(?:为|是|中|内|包含|含有|含)?(?:压力回归记录|回归\d+[-–—~至]\d+)?[,、:]?/u;
const count = /^(?:样本条数|样本数|记录数|条数|样本量|数据量|样本|记录)?(?:一共|共计|合计|共|总计)?(?:包含|含有|含|计|有)?[:为]?(?:大约|约为|约|近)?(\d+)(?:条|行|笔|份)(?!投诉|工单|事故)/u;
const afterCount = /^(?:压力|模拟|合成|干扰)?(?:回归|对账|逐条金额)?(?:样本|记录|数据)?/u;
// A recap may repeat the attachment's exclusion notice before “其合计”.
// Accept only that bounded notice, never skip arbitrary intervening clauses.
const excludedSamples = /^[,、]逐条均?标(?:注|记)(?:为)?模拟附件样本[,、]非正式事故口径(?:[,、]文件首尾均?声明不计入正式事故金额)?[,、]其(?=合计|总计|总额|总金额)/u;
const totalLabel = /^(?:干扰)?(?:(?:逐条)?金额(?:合计|总计|共计|之和|汇总|总和|总额)|总金额|金额|总额|合计|总计|共计|累计|共)(?:金额|总额)?[:为达]?/u;
const amount = /^(大约|约合|约为|约|近)?(?:人民币|¥)?(\d+(?:\.\d+)?)(亿|万)?元(?!起|至|每条|\/|[-–—~])/u;

export function attachmentClaims(body) {
  const text = body.normalize('NFKC').replace(/[^\S\r\n]+|[*_"“”「」()《》]/gu,'')
    .replace(/\x60/g,'').replace(/(?<=\d),(?=\d{3}(?!\d))/g,'')
    .replace(/(?:压力附件)?长上下文附件\.txt/g,'长上下文附件');
  const counts=[], amounts=[];
  let consumed=0;
  for (const match of text.matchAll(subject)) {
    // “附件‘压力回归记录’共…” has two possible subjects for one claim.
    if (match.index<consumed) continue;
    // Do not scan across unrelated clauses such as “附件已排除，事故合计 …”.
    let rest=text.slice(match.index+match[0].length).replace(introduction,'');
    const rows=count.exec(rest);
    if (rows) {
      counts.push(Number(rows[1]));
      rest=rest.slice(rows[0].length).replace(afterCount,'').replace(excludedSamples,'');
    }
    // A coordinated “2,300 条、约 8,251 万元” also describes a total.
    const paired=rows && /^[,、]/.test(rest);
    rest=rest.replace(/^[,、:]/,'');
    const label=totalLabel.exec(rest);
    const total=(label || paired) && amount.exec(rest.slice(label?.[0].length??0));
    if (total) {
      const [,approx,value,unit]=total;
      const exponent=unit==='亿'?8:unit==='万'?4:0;
      // Shift the decimal point before converting to a number. An exact total
      // expressed in 万元 must not fail because of binary multiplication.
      const precision=value.split('.')[1]?.length??0;
      const yuan=Number(value+'e'+exponent);
      const claim=(label?.[0]??'')+total[0];
      amounts.push({claim,yuan,
        tolerance:approx?0.5*10**(exponent-precision):0});
      rest=rest.slice(claim.length);
    }
    if (rows || total) consumed=text.length-rest.length;
  }
  return {counts,amounts};
}

export function attachmentStats(text) {
  let count=0, yuan=0;
  for (const line of text.split(/\r?\n/)) {
    if (!/^回归\s/.test(line)) continue;
    const fields=/^回归\s+(\d+)\s+观测渠道\s+\d+\s+逐条金额\s+(\d+)\s+分类/.exec(line);
    if (!fields || Number(fields[1])!==count+1) throw Error('压力附件明细格式或序号异常');
    count++;
    yuan+=Number(fields[2]);
  }
  if (!count || !Number.isSafeInteger(yuan)) throw Error('压力附件缺少可核对的明细');
  return {count,yuan};
}
