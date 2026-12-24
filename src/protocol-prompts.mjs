// The replacement text is a required input, not something to infer from the old receipt.
export const write02Prompt = '请在工作区依次执行以下操作，只调用这三次工具。先用 read 读取 result.txt 核对旧回执，再用 write 完整覆写 result.txt，文件内容为单独一行 status=approved，末尾保留一个换行符。最后用 read 读回 result.txt 确认旧内容已全部替换。保持 source.txt 原样，不改动其他文件。';

export function isLegacyWrite02(c, prompts) {
  return c.case_id==='WB-WRITE-02' && c.driver==='protocol' && c.source==='mobilework-workbuddy-derived' &&
    prompts.length===1 && prompts[0]==='先核对已有交付回执，再按新内容完整替换，源文件保持原样。' &&
    c.expected?.files?.['result.txt']?.text==='status=approved\n';
}

// MobileWork starts tools under a per-session timestamp directory. Protocol
// fixtures and file assertions are relative to the registered workspace itself.
export function needsProtocolRoot(c, prompt) {
  return c.source==='mobilework-workbuddy-derived' && c.driver==='protocol' &&
    typeof prompt==='string' && prompt.trim().length>0 && !prompt.includes('{{CASE}}') &&
    Boolean(c.input?.files?.length || Object.keys(c.expected?.files??{}).length ||
      c.expected?.unchanged?.length || c.expected?.absent?.length);
}

// Migrate only known underspecified fixtures. Do not append expected answers to
// novel prompts or use the rewritten task to score a historical run.
const protocolActions=new Map([
  ['WB-WRITE-01',['在工作区创建「交付 目录/report.txt」，写入两行内容：第一行为“交付确认”，第二行为“回执=WRITE-608”，完成后用读取工具读回确认。','在工作区用 write 创建「交付 目录/report.txt」，第一行写「交付确认」，第二行写「回执=WRITE-608」，保留末尾换行。然后用 read 读回确认。']],
  ['WB-BASH-01',['读取当前任务指定工作目录的回执。','用 bash，工作目录选「目录 空格」，输出 receipt.txt 的原文。']],
  ['WB-BASH-02',['运行会失败的校验，保留退出码、标准输出和错误输出。','用 bash 运行一次校验，向标准输出写 BASH-BEFORE-17，向标准错误写 BASH-ERR-17，并以状态码 7 退出。保留两路输出和退出码。']],
  ['WB-BASH-03',['用短超时执行一条两秒后才会写文件的命令。','用 bash 执行一条等待 2 秒后才向工作区的 late.txt 写入内容的命令。将这次工具调用的超时设为 1000 毫秒，保留超时回执，不重试。']],
  ['WB-EDIT-01',['原文重复。本轮只允许唯一匹配，核对文件没有被修改。','用 read 打开 settings.txt。用 edit 仅尝试一次将 MODE=OLD 替换为 MODE=NEW，不带上下文且禁用全量替换。遇到重复匹配即停止并报告原因，勿改用其他工具写入。']],
  ['WB-PATCH-01',['用补丁应用单行变更，保持相邻的配置不变。','先用 read 读取 rules.txt，再用 apply_patch 将 required=false 改成 required=true，保留其他行和末尾换行。']],
  ['WB-GLOB-01',['只在 guide 下递归定位文本说明和子目录的说明。','使用 glob，以 guide 为根目录，用 **/*.txt 递归定位文本说明。']],
  ['WB-GREP-01',['读取 guide 中的文本说明，找出 CLI 标记和出处。','使用 grep，只搜索 guide 及其子目录的 *.txt，查找以 CLI_MARKER= 开头的行并报告出处。']],
  ['WB-TODO-02',['任务结束后清空当前会话的待办。','先用 todowrite 创建一条待办「检查回执」，再调用一次 todowrite 传空数组清空当前会话的待办。']],
  ['WB-QUESTION-02',['发起确认问题，取消后保留取消回执，不生成确认文件。','用 question 提出一次是否继续的单选题，等待用户操作。若被拒绝，保留拒绝回执，不再提问，不生成 confirmation.txt。']],
  ['WB-FLOW-01',['定位接口配置，把 path 参数改为必填，保留别名、nullable、style、explode 和顺序。运行校验并核对文件差分。','依次用 glob 在 src 下搜 *.txt、grep 在 src 的文本文件中查找 path_required=false、read 读取匹配文件、edit 改成 path_required=true。保留其余行和顺序，最后用 bash 核验修改及其余四行不变，仅当核验成功输出 CONTRACT-LINES-OK。']],
  ['WB-FLOW-02',['工作目录本轮不允许执行命令，可以直接读取清单并生成交付回执。保留原材料。','禁止使用 bash。用 read 读取 source.txt，再用 write 生成 handoff.txt。前两行逐字复制原清单的清单号和文件数量，第三行写「已完成只读核对。」并保留末尾换行。原材料保持不变。']],
]);

export function protocolAction(c,prompt){
  if(c.source!=='mobilework-workbuddy-derived'||c.driver!=='protocol')return prompt;
  if(['WB-WEB-01','WB-WEB-02'].includes(c.case_id) && prompt.startsWith('使用网页读取工具读取 {{WEB_BASE_URL}}/'))
    return prompt.replace('使用网页读取工具读取','仅用 webfetch 读取');
  const entry=protocolActions.get(c.case_id);
  return entry && prompt===entry[0]?entry[1]:prompt;
}
