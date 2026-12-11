import { submissionReceiptLabel } from './submission-receipt.mjs';
import { sessionPromptReceiptChecks } from './module-contract.mjs';

// Each required checkpoint lists the cases that must prove it.
// Named checks narrow a case to the actual stage and keep unrelated stages independent.
const checkpoint = (id, title, scope, caseIds, options = {}) => ({
  id, title, scope, caseIds, ...options,
});
const caseCheck = (id, title, scope, caseId, labels, options = {}) =>
  checkpoint(id, title, scope, [caseId], { checks: { [caseId]: labels }, ...options });
const chain = (id, title, moduleIds, checkpoints, optimization, version = '1.0.0') => ({
  id, title, moduleIds, version, checkpoints, optimization,
});
const metric = (signal, lever) => ({ signal, lever });

export const modules = [
  { id: 'ws', title: '工作区与引擎实例', chains: ['workspace-runtime', 'workspace-switch'] },
  { id: 'ses', title: '会话与恢复', chains: ['session-send', 'session-recovery'] },
  { id: 'model', title: '模型、提示词与上下文', chains: ['model-request'] },
  { id: 'agent', title: 'Agent Loop 与工具执行', chains: ['agent-tool-loop'] },
  { id: 'hitl', title: '审批与追问', chains: ['hitl-decision'] },
  { id: 'file', title: '附件与产物交付', chains: ['file-ingress', 'file-delivery'] },
  { id: 'mem', title: '账号记忆与会话压缩', chains: ['memory-account', 'memory-compaction'] },
  { id: 'telemetry', title: '链路遥测', chains: ['trace-correlation'] },
];

const fullStage = (id, title, label, options) =>
  caseCheck(id, title, 'desktop', 'FLOW-SESSION-E2E', [label], options);
const loopbackStage = (id, title, label) =>
  caseCheck(id, title, 'local', 'FLOW-SESSION-LOOPBACK', [label]);

export const chains = [
  chain('workspace-runtime', '工作区登记、目录隔离与实例租约', ['ws'], [
    checkpoint('route-instance', '按工作区和目录选择目标实例', 'local', ['MOD-WS-CONTRACT'],
      { evidence: '产品内部路径、实例与工作区登记契约的定向回归' }),
    caseCheck('stale-lease', '旧租约被拦截，新租约恢复原快照', 'local', 'SES-LEASE-RESTART',
      ['服务重启后旧租约返回结构化 409，重建后用新租约读到同一会话快照且未重复写入'],
      { evidence: '真实隔离工作区服务和回环 HTTP 收据' }),
  ], [
    metric('工作区准备耗时及同目录初始化次数', '分别计根目录和会话目录，对同代次的重复准备去重'),
    metric('租约换代后的 409 次数和恢复至首个成功快照的耗时', '统一换代入口，使 client 重建、快照读回和 SSE 使用同一代次'),
  ]),

  chain('workspace-switch', '真实桌面运行中切换工作区再返回', ['ws'], [
    caseCheck('origin-active', '离开 A 时原用户轮仍在运行', 'desktop', 'WS-ABA-LIVE',
      ['在 A 观察到同一用户轮仍在执行']),
    caseCheck('background-terminal', 'A 在 B 可见期间结束，B 不显示 A', 'desktop', 'WS-ABA-LIVE',
      ['原轮在 B 可见期间结束且 B 未显示 A 的消息']),
    caseCheck('return-assistant', '返回 A 只显示一次原助手消息', 'desktop', 'WS-ABA-LIVE',
      ['返回 A 后显示原助手消息和校验值一次']),
    caseCheck('sidebar-receipts', '双向侧栏操作与目标工作区绑定一致', 'desktop', 'WS-ABA-LIVE',
      ['侧栏双向交互与目标工作区路由一致']),
  ], [
    metric('B 可见与 A 正文恢复各自的 P50/P95', '把列表、实例预热、正文快照三个阶段分开采样，复用无变化的目录实例'),
  ], '1.1.0'),

  chain('session-send', '会话首发、续问、停止与归属', ['ses'], [
    checkpoint('admission', '提交、消息归属和终态合并契约', 'local', ['MOD-SES-CONTRACT']),
    caseCheck('submission-contract', '工作区服务的空 204 与操作 ID 重试语义', 'local', 'MOD-SES-CONTRACT',
      sessionPromptReceiptChecks.map(check => check.label)),
    caseCheck('two-turns', '桌面两轮归属同一会话，用户消息 ID 逐轮更新', 'desktop', 'SES-02',
      ['已完成预期轮次并可关联同一会话', '最终回复 text 精确匹配', '最终回复 visible_text 精确匹配']),
    caseCheck('submission-receipt', '桌面两轮各有与原消息关联的工作区操作回执', 'desktop', 'SES-02',
      [submissionReceiptLabel]),
    checkpoint('late-frames', '停止后旧 delta 和完整 part 不覆盖任何活跃轮', 'local', ['SES-STOP-MATRIX'],
      { evidence: '七种回放包括空闲、新轮进行中、新轮完成、工作区隔离和正常对照' }),
  ], [
    metric('首发至首个可见消息的耗时与异步受理成功率', '按同一用户消息拆分 HTTP 受理、引擎持久化与 UI 读回'),
    metric('旧 run 覆写次数和重复终态次数', '按助手父消息与运行代次校验旧帧，再应用状态变化'),
  ], '1.2.0'),

  chain('session-recovery', 'SSE 断流、快照对账与刷新读回', ['ses', 'ws'], [
    checkpoint('loopback-outage', '回环 EOF 和 TCP reset 后补齐正文、待办及终态', 'local', ['SES-SSE-LOCAL'],
      { evidence: '按名称校验 HTTP、SSE 和客户端对账的通过收据' }),
    caseCheck('saved-snapshot', '桌面刷新前后真实服务保留两条原消息', 'desktop', 'SES-RELOAD-LIVE',
      ['在真实服务内预置两对已完成消息并读回原 ID', '刷新后工作区服务保留两条原助手正文']),
    caseCheck('render-after-reload', '桌面刷新后两条原助手消息各显示一次', 'desktop', 'SES-RELOAD-LIVE',
      ['页面刷新后两条原助手消息各显示一次']),
    caseCheck('desktop-outage', '目标 SSE 已消费并确实被定向关闭，断流窗内原轮有更新', 'desktop', 'SES-SSE-LIVE',
      ['观察到本测试工作区消费真实 SSE 数据', '断流前原轮处于在途状态',
        '定向关闭的是实际已建立的 SSE 流', 'SSE 中断窗口确有原轮更新']),
    caseCheck('desktop-reconnected', '新连接握手，界面恢复同一助手消息且无重复', 'desktop', 'SES-SSE-LIVE',
      ['观察到断流后的有效新 SSE 握手和数据', '重连后界面恢复同一助手消息且只显示一次']),
    caseCheck('browser-snapshot', '浏览器可观察到断流后的快照补读', 'desktop', 'SES-SSE-LIVE',
      ['浏览器观察到中断后的原会话正文或快照补读'], { required: false, evidence: 'CDP 不覆盖桌面 IPC' }),
  ], [
    metric('断流至新连接握手和原助手重新可见各自的耗时', '按重连时水位对账，用权威快照补齐缺口并去重'),
    metric('刷新后缺失消息数和重复气泡数', '对齐工作区注册、会话恢复请求和渲染订阅'),
  ]),

  chain('model-request', '模型准备、上下文组装和模型请求', ['model'], [
    caseCheck('context-assembly', '上下文层级、稳定字节及压缩续接', 'local', 'MOD-MODEL-CONTRACT',
      ['附件材料进入用户段而保持 system 字节连续', '上下文段按固定层级组合且层内序稳定',
        '已核验原 system 跨压缩和进程重启稳定续接']),
    caseCheck('proxy-routing', 'Auto 路由正确重写并拒绝异常载荷', 'local', 'MOD-MODEL-CONTRACT',
      ['Auto 被实际代理重写到预期模型和推理强度', '代理拒绝畸形或伪造的 Auto 路由内容']),
    checkpoint('request-contract', '模型选择、提示词组装、代理与用量归属', 'local', ['MOD-MODEL-CONTRACT'],
      { evidence: '产品渲染、服务或本机代理测试，不从回环结果推断生产网关表现' }),
    caseCheck('desktop-response', '两个真实用户轮均绑定完整会话，最终回复与界面一致', 'desktop', 'SES-02',
      ['已完成预期轮次并可关联同一会话', '最终回复 text 精确匹配', '最终回复 visible_text 精确匹配'],
      { evidence: '已登录桌面两轮真实模型终态。网关路由和用量以可观测收据为准' }),
  ], [
    metric('模型请求至首个事件耗时、同前缀对照的缓存 token 命中率', '使用同模型同夹具对照提示词稳定部分与动态前缀'),
    metric('网关重试、模型失败及回退次数', '分开计业务发送、自动压缩与其他后台模型请求，按原用户轮聚合'),
  ]),

  chain('agent-tool-loop', 'Agent 调度、工具结果回注与父子会话归属', ['agent'], [
    caseCheck('tool-admission', '工具入口按策略准入，界面区分占位与真实执行', 'local', 'MOD-AGENT-CONTRACT',
      ['区分尚未落地的工具占位和真实工具运行状态', '工具执行入口遵守运行时工具策略']),
    caseCheck('tool-persistence', '工具回读保持原持久化来源，子智能体归属明确', 'local', 'MOD-AGENT-CONTRACT',
      ['工具结果回读和摘要沿用同一持久化来源', '两种子智能体工具入口都能关联到父任务显示']),
    checkpoint('tool-contract', '工具装载、参数校验、结果回写及异常归属', 'local', ['MOD-AGENT-CONTRACT']),
    checkpoint('desktop-tool', '真实任务工具读回文件内容，保留工具与原对话关系', 'desktop', ['FIL-21'],
      { evidence: '三份附件有各自的读取标记，按原轮结果和桌面可见结果核对' }),
    checkpoint('delegation', '专家团子会话及工具结果回到各自发起的父轮', 'desktop', ['INT-01'],
      { evidence: '使用实际已配置的专家团。账号缺少对应能力时保留受阻结果' }),
  ], [
    metric('工具每轮执行次数、重试次数及执行耗时分位数', '去除重复工具候选并按 callID 去重，不改变授权和错误回写'),
    metric('子会话归错父轮或无法关联的次数', '同时使用子会话 ID 和原父工具 Part 归属，保留后续排队轮对照'),
  ]),

  chain('hitl-decision', '待办生成、允许与拒绝、恢复原工具', ['hitl', 'agent'], [
    checkpoint('hitl-contract', '审批路由、追问应答和待办清除的契约', 'local', ['MOD-HITL-CONTRACT']),
    caseCheck('question-resume', '隔离 Coder 追问应答关联同一轮并恢复工具', 'local', 'FLOW-SESSION-LOOPBACK',
      ['原轮 question 请求、答复回执及工具结果一致']),
    caseCheck('permit-once', '允许一次的点击与原调用关联，读取恰当完成', 'desktop', 'INT-02',
      ['父轮和子会话属于本题', '按钮决策与同一审批 HTTP 回执一致', '子工具读取终态', '父轮可见回复与读取决策一致']),
    caseCheck('reject', '拒绝回执关联原审批且工具无副作用', 'desktop', 'INT-03',
      ['父轮和子会话属于本题', '按钮决策与同一审批 HTTP 回执一致', '子工具读取终态', '父轮可见回复与读取决策一致']),
  ], [
    metric('审批点击至应答回执、响应至原工具恢复各自的耗时', '精确匹配原 requestID、工具 callID 和审批目录，减少无效路由查询'),
    metric('重复待办数和拒绝后副作用次数', '只按已验证的最终决策完成对应工具，审批和追问分别保留原会话'),
  ]),

  chain('file-ingress', '附件上传、会话绑定与部分失败重试', ['file'], [
    checkpoint('attachment-contract', '文件路由、输入范围和内容契约', 'local', ['MOD-FILE-CONTRACT']),
    checkpoint('multi-attachment', '桌面同轮提交三种文件并由本轮工具逐个读到', 'desktop', ['FIL-21']),
    caseCheck('partial-outcome', '两文件首发一成一败，重试后顺序与字节保持一致', 'local', 'FILE-RETRY-PARTIAL',
      ['首发 A 成功、B 返回 413，组装中止并仅保留 A', '重试两文件按原顺序关联且内容哈希相同']),
    caseCheck('retry-idempotent', '附件重试复用已上传路径、无重复文件', 'local', 'FILE-RETRY-PARTIAL',
      ['重试复用 A 原路径且不重复落盘']),
  ], [
    metric('部分失败后的重传文件数和重复落盘数', '按原会话、输入身份和还在有效期内的回执复用已成功项'),
  ]),

  chain('file-delivery', '产物登记、预览、下载与同会话续问', ['file', 'ses'], [
    caseCheck('register', '文件登记在所属会话中仅出现一次', 'local', 'FILE-DELIVERY-HTTP',
      ['会话产物由空清单变为单条同源登记']),
    caseCheck('delivery-bytes', '预览和按 ID 下载的 SHA-256 与源文件相同', 'local', 'FILE-DELIVERY-HTTP',
      ['预览、raw 与按 ID 下载内容均匹配磁盘 SHA-256']),
    checkpoint('concurrent-registration', '同目标并发登记保持两份有效回执及同一交付键', 'local',
      ['FILE-OUTBOX-COLLISION'], { evidence: '同时保留串行复用及不同目录同名文件并发对照' }),
    checkpoint('desktop-delivery', '桌面同轮工具读写并登记，预览下载后在原会话续问', 'desktop', ['FILE-DESKTOP-E2E']),
  ], [
    metric('并发登记异常、重复交付键和字节校验失败次数', '按真实来源和目标文件限制竞争，统一登记与读回使用的产物键'),
    metric('原轮终态至产物列表、预览和下载各自的耗时', '复用已确认的源权威与已完成的登记回执'),
  ]),

  chain('memory-account', '账号记忆整理、隔离和首个请求读回', ['mem', 'model'], [
    checkpoint('memory-contract', '增量整理及账号读写和状态契约', 'local', ['MOD-MEM-CONTRACT']),
    checkpoint('scope-guards', '写回、关闭整理、删除、换号及迟到保护', 'local', ['MEM-ACCOUNT-ISOLATION']),
    checkpoint('first-request', '新会话的首个 system 注入已保存的正确版本', 'local', ['MEM-FIRST-REQUEST'],
      { evidence: '隔离账号内捕获首个 SDK 请求并使用正对照；禁止以最终回答偶然命中代替请求证据' }),
    checkpoint('inference-readback', '真实模型入口分别读到自动和手动保存的账号记忆版本',
      'mixed', ['MEM-01', 'MEM-03'], { evidence: '隔离账号/引擎经真实桌面模型代理，仅按可采到的首个模型请求报告' }),
  ], [
    metric('首个请求正确读取指定记忆版本的次数占比', '用单一执行身份绑定读取、删除和记忆版本，把工具兜底命中留为独立字段'),
    metric('整理耗时与 checkpoint 推进次数', '按已经确认的来源增量整理，应用前校验账号代次'),
  ]),

  chain('memory-compaction', '同会话压缩与原主题续接', ['mem', 'model'], [
    caseCheck('checkpoint-context', '压缩上下文保留权威清单及完成状态', 'local', 'MOD-MEM-CONTRACT',
      ['压缩上下文保留权威检查清单及已完成状态']),
    caseCheck('auto-threshold', '低用量不压缩，超过阈值后产生摘要并续接', 'mixed', 'MOD-07',
      ['受控低用量未触发自动压缩', '受控超限用量触发自动压缩、产生摘要、续接消费摘要'],
      { evidence: '该阶段为真实 Coder 加受控模型与阈值，整题还依赖桌面代理；生产默认窗口的保尾表现须独立采集' }),
    caseCheck('summary-consumed', '同会话摘要归属原轮，实际续问模型请求消费摘要', 'mixed', 'MOD-07',
      ['真实引擎生成压缩控制消息及同会话摘要子消息', '续接回答与原任务关联，实际模型请求使用了本次摘要']),
    checkpoint('quality', '压缩后账本 14 项业务事实保持正确', 'mixed', ['MOD-07']),
  ], [
    metric('压缩前后上下文 token 数和续接的投入耗时', '按触发阈值、保尾量和摘要长度拆分对照'),
    metric('原轮续跑次数、压缩后业务事实命中率', '比对原始账本逐字段新旧答案，保留已完成工具的关键回执'),
  ]),

  chain('trace-correlation', '操作、会话、模型、工具和界面追踪归属', ['telemetry'], [
    caseCheck('proxy-register', '代理调用登记保留稳定字段和顺序', 'local', 'MOD-TELEMETRY-CONTRACT',
      ['模型调用登记使用稳定字段并按发生顺序写入']),
    caseCheck('span-correlation', '引擎、代理和子回合关联原 span', 'local', 'MOD-TELEMETRY-CONTRACT',
      ['按实际 traceId 与 spanId 对齐引擎和代理，避免误消费内部调用', '模型请求工具和终态日志挂载本轮正确 span',
        '子回合归属已存在链路，不重复创建 run span']),
    checkpoint('trace-contract', '引擎登记、模型代理关联及日志隐私契约', 'local', ['MOD-TELEMETRY-CONTRACT']),
    checkpoint('desktop-trace', '真实桌面回合的入口、模型与可见证据可按关联键回查', 'desktop', ['SES-02'],
      { evidence: '会话和父用户轮是最低关联键。缺失产品 operationId、traceId 等按证据缺口报告' }),
  ], [
    metric('操作 ID、模型调用 ID、traceId/spanId 各自覆盖率和候选占比', '在同一原回合上分别记录受理、引擎终态和 UI 读回，优先使用精确 span'),
    metric('重复订阅数、日志扫描开销和采集失败次数', '按连接代次与会话过滤，内部标题、整理和主模型请求分开计数'),
  ]),

  chain('full-session', '真实桌面会话完整链路', ['ws', 'ses', 'model', 'agent', 'file', 'telemetry'], [
    fullStage('workspace-ready', '工作区就绪且草稿绑定', '工作区已登记且草稿绑定到同一 workspaceId'),
    fullStage('attachment-ready', '合成附件进入首轮草稿', '首轮草稿已加载本题合成附件'),
    fullStage('session-submit', '首轮提交有对应会话和用户消息', '首轮提交后观察到同一工作区与会话的用户消息'),
    fullStage('tool-read', '模型工具在原轮读取本题实际附件', '本题附件已进入原会话首轮，read 工具读取的文件包含测试标记'),
    fullStage('model-terminal', '模型终态归属同一会话和父用户消息', '本题原轮有同一会话与父用户消息的模型终态'),
    fullStage('artifact-register', '写入并登记原轮产物', '原轮写入本题产物并通过 result_file 登记'),
    fullStage('artifact-preview', '真实工作台预览出现校验值', '通过真实工作台交付卡打开对应文件并看到测试标记'),
    fullStage('artifact-download', '真实下载文件与登记源 SHA-256 一致', '从工作台下载到本题隔离目录，下载字节与登记源哈希一致'),
    fullStage('session-followup', '预览下载后沿用原会话完成续问', '下载后 UI 续问使用原 sessionID，助手复述同一标记'),
    fullStage('submission-receipt', '桌面首发和续问都能按消息查到操作回执', submissionReceiptLabel),
    fullStage('trace-join', '提交及模型证据有可关联的真实标识', '同一 workspaceId 和 sessionID 的提交与模型关联键已记录',
      { evidence: '网关或 OTel 未返回的字段明确留缺，不能根据时间窗填造关联' }),
  ], [
    metric('完整桌面用例通过率、必测阶段证据覆盖率及最早未达检查点', '按工作区、原用户轮和产物键复用同一批收据，优先排查最早缺失阶段'),
    metric('异步受理、引擎完成、产物可见、预览及下载各阶段耗时', '保留各段时钟与结果，避免模型延迟归入桌面恢复或文件路径'),
  ], '1.1.0'),

  chain('full-session-loopback', '隔离工作区、Coder SDK 与追问完整链路',
    ['ws', 'ses', 'model', 'agent', 'hitl', 'file', 'telemetry'], [
    loopbackStage('workspace-session', '隔离工作区与会话目录归属一致', '隔离工作区与 Coder 会话目录归属一致'),
    loopbackStage('attachment-upload', '附件由工作区服务实际上传且字节一致', '本题附件经工作区服务上传且字节一致'),
    loopbackStage('session-submit', 'SDK 受理首轮并持久化原用户消息', '同一会话经 SDK 受理首轮并持久化原用户消息'),
    loopbackStage('tool-read', '原轮读取上传的附件校验值', '模型循环执行原轮 read 工具并取得附件校验值'),
    loopbackStage('hitl-answer', '追问、应答回执和工具结果关联原轮', '原轮 question 请求、答复回执及工具结果一致'),
    loopbackStage('artifact-register', '写入并登记同一个产物', '原轮 write 和 result_file 成功登记同一产物'),
    loopbackStage('delivery-bytes', '预览和下载字节匹配产物哈希', '工作区服务预览和下载与产物 SHA-256 一致'),
    loopbackStage('session-followup', '原会话续问关联新用户消息且核对校验值',
      '同一 sessionID 续问关联新用户消息并得到原校验值'),
    loopbackStage('trace-join', 'SDK、引擎、工具与模型请求证明同轮归属', '同轮 SDK 回执、引擎消息、工具调用及模型请求可关联'),
    loopbackStage('submission-receipt', 'SDK 首发和续问都能按消息查到工作区操作回执', submissionReceiptLabel),
  ], [
    metric('受理至工具结果、追问应答至恢复、终态至可下载各阶段耗时',
      '保留原 sessionID 和首发用户消息，按受控模型的固定工具路径分段对照'),
    metric('产物哈希匹配率和同轮证据覆盖率', '使用固定输入与模型脚本定位协议退化，真实桌面表现单独验收'),
  ], '1.1.0'),
];
