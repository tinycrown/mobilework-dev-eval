function recoveryCase(caseId, title, transport, steps, acceptance, timeoutSeconds, oracle = {}) {
  return {
    case_id: caseId,
    title,
    source: 'mobilework-recovery',
    group: 'mobilework-recovery',
    driver: 'scenario',
    transport,
    input: { steps },
    expected: { business: acceptance, oracle },
    benchmark: { timeout_s: timeoutSeconds },
  };
}

export const recoveryCases = [
  recoveryCase('SES-STOP-MATRIX', '停止后旧帧与新轮隔离', 'local',
    '冻结旧轮正文，分别在空闲、新轮运行和新轮完成时重放旧 delta、part 更新及完成帧，并验证工作区隔离。',
    '旧轮正文不变，新轮正文、回合代次和终态保留，另一工作区不串内容。', 90),
  recoveryCase('SES-LEASE-RESTART', '内嵌服务换代后用新租约读快照', 'local',
    '读初始快照，重启隔离服务，先带旧代次请求，再按当前登记代次重读。',
    '旧代次返回结构化 409，未到达引擎。新代次读回同一会话、助手 ID 和正文，无重复写请求。', 90),
  recoveryCase('SES-SSE-LOCAL', '回环 HTTP 断流和快照对账', 'local',
    '在真实回环 SSE 分别制造 EOF 和 TCP reset，保留快照接口，令新正文或待办落在断流区间。',
    '新连接发起对账，补齐正文、待办和终态，旧事件不重复写入。', 120),
  recoveryCase('WS-ABA-LIVE', '真实桌面运行中 A→B→A', 'desktop',
    '在隔离 A 中开始一轮并确认已受理。尚无终态时切 B，待 A 在 B 可见期间完成后返回 A。',
    'B 不显示 A 的内容，返回 A 显示唯一的原助手消息及校验值。分别记录路由、操作标识与时序。', 270),
  recoveryCase('SES-RELOAD-LIVE', '真实桌面刷新恢复原会话正文', 'desktop',
    '通过正式 Coder 种子接口在新建会话写入两轮已完成的合成消息，核实持久化记录后刷新目标页面。',
    '保留工作区和会话 ID，两条原助手消息及各自校验值各出现一次；引擎记录与桌面可见性独立验收。', 120),
  recoveryCase('SES-SSE-LIVE', '真实桌面定向断流和重连', 'desktop',
    '确认隔离会话有本机 SSE，并在轮次运行时只断开该流，保持工作区服务和引擎运行。',
    '观察旧流终止及新流连接，原轮结果由快照或新流补齐且仅显示一次，记录恢复时延。', 300),
  recoveryCase('FILE-RETRY-PARTIAL', '附件部分上传失败后的幂等重试', 'local',
    '同会话上传两个已知字节的附件，令 A 成功、B 超限，再按原顺序重试。',
    '首轮可诊断，重试使用稳定 A 路径，B 恢复，两个附件按原顺序且哈希一致，无重复文件。', 90),
  recoveryCase('FILE-OUTBOX-COLLISION', '同目标并发产物登记', 'local',
    '并发登记同一源文件，同时用串行和不同目录同名作为对照。',
    '同目标每次返回有效回执，交付键稳定，产物字节匹配。不同文件可并发登记。', 90, { concurrentPairs: 12 }),
  recoveryCase('FILE-DELIVERY-HTTP', '同会话产物登记、预览与下载哈希', 'local',
    '用隔离工作区服务登记已知字节的产物，按同一会话读取列表、预览、raw、按 ID 下载。',
    '清单存在唯一预期产物，下载、预览和源文件字节哈希一致。', 90),
  recoveryCase('FILE-DESKTOP-E2E', '真实桌面附件首发、交付与续问', 'desktop',
    '为项目创建合成附件，通过桌面首发让模型读取并生成产物，打开工作台预览并下载，再续问。',
    '同一会话可关联用户消息、read、写入及 result_file，预览与下载字节可校验，续问保持原会话。', 360),
  recoveryCase('MEM-FIRST-REQUEST', '新会话首发是否读取已保存账号记忆', 'local',
    '给隔离账号写入测试记忆及版本，观察目标会话正常发送入口的首次 SDK 请求和记忆读取。',
    '严格要求首次 system 含指定版本标记。正对照确认捕获有效，并与最终回答分开评分。', 120),
  recoveryCase('MEM-ACCOUNT-ISOLATION', '账号记忆写回、删除、切换与迟到保护', 'local',
    '验证生成后的文档和 checkpoint，关闭生成、切换账号、删除记忆，并尝试提交旧账号迟到结果。',
    '新旧账号互不串入，关闭生成保留既有文档，删除只影响目标账号，换代后的旧写回被拒绝。', 120),
];

export const recoveryCaseIds = recoveryCases.map(row => row.case_id);
export const localRecoveryCaseIds = recoveryCases.filter(row => row.transport === 'local').map(row => row.case_id);

export function recoverySuite(name) {
  if (name === 'recovery') return recoveryCaseIds;
  if (name === 'local-recovery') return localRecoveryCaseIds;
  throw Error('未知测试集 ' + name + '，可选 recovery、local-recovery');
}
