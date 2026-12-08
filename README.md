# MobileWork dev 客户端自动化测试

在 Windows 上双击 [一键测试.cmd](一键测试.cmd)，项目会连接已经打开的 MobileWork dev 客户端，按配置顺序执行测试，在指定目录生成报告。默认使用公众版产品目录和本机精选数据集。项目自带 UI 驱动和采集代码，运行需要 Node.js 22.15+。

## 第一次使用

1. 打开 [config.json](config.json)，确认 `clientRoot` 指向要测的客户端源码，`datasetRoot` 指向含 `catalog.jsonl` 的数据集，`outputDir` 指向希望存放结果的目录。默认输出为项目下的 `runs/`。相对路径以配置文件所在目录为基准。
2. 如果现有 dev 客户端已经开放 `http://127.0.0.1:9223`，直接使用它。常规 `pnpm dev` 启动时没有打开调试端口的，需要在下次启动时用 [启动可测试的Dev.cmd](启动可测试的Dev.cmd)。此入口在配置的产品目录运行 `pnpm dev`，传入产品支持的本机调试开关，保留现有登录资料和环境选择。需要产品 checkout 的开发依赖、pnpm 和 Bun 已就绪。启动脚本也可使用产品已准备好的 sidecars Bun。
3. 登录测试账号，进入工作台，双击 [一键测试.cmd](一键测试.cmd)。脚本也可在设定时限内等待登录。每题创建独立的测试工作区和会话；审批题点击对应的「允许一次」或「拒绝」。结束后打开终端显示的 `报告.md`。

默认等待连接 45 秒、等待登录 180 秒，可用 `connectTimeoutMs`、`loginTimeoutMs` 调整。`cdpUrl` 只接受带端口的本机地址。使用已有窗口时，脚本会先核对 dev 页面和 MobileWork 桌面桥，结束时断开调试连接，保留客户端与本轮文件。测试期间请把这个窗口留给脚本操作。

要用生产构建的前端执行桌面验收，可在关闭当前测试窗口后运行以下命令。前端与桌面使用同一个 `MOBILEWORK_ENV`，默认与产品 dev 启动一致。`PORT` 是前端端口，默认 5173。`--config` 可指向专用测试配置。同一登录档案需要沿用之前的前端端口。

```powershell
$env:MOBILEWORK_ENV = 'prod'
& '.\启动可测试的Dev.cmd' --compiled-renderer
```

客户端就绪后，用 `node src/main.mjs --case FIL-21` 复测三附件链路。`run.json` 中的 `target.rendererBundle` 记录实际连接的前端类型。

## 跑哪些题

默认 `caseIds` 包含精选基础 15 题和恢复专项 12 题。以下 8 条精选题用客户端工作台执行。

| 范围 | 用例 |
| --- | --- |
| 会话和文件 | SES-02 同一会话两轮续问，FIL-21 三种附件同轮上传和回答 |
| 工具与产物 | OPS-C09 执行订单清洗并核对产物，OPS-C03 长材料事实核对，OPS-C20 三轮修订与最终文档 |
| 跨模块交互 | INT-04 运行中切换工作区并返回，INT-02 允许一次，INT-03 拒绝读取 |

另 7 条有专项执行入口。执行结果中的 `special.scope` 描述实际运行的层级，`special.checks` 列出逐项验收，`special.artifacts` 给出本题证据文件的相对路径。驱动缺少账号能力、未观察到指定事件或业务断言失败的原因写入本题记录。

这 7 条的专项驱动是测试项目内的脚本，随一键入口加载。记忆和压缩用例依赖客户端 checkout 随附的 Bun、`evals/unified/engine-connection.mjs` 和可用的本机沙箱。它们使用独立引擎与隔离存储，本机沙箱配置沿用该连接器，真实模型请求走已经登录的桌面客户端代理。

| 用例 | 核验内容 |
| --- | --- |
| BND-SES-03 | 同一会话停止旧轮、开始新轮后，向产品事件处理逻辑注入迟到事件及重放，检查两轮归属和终态 |
| BND-OPS-02 | 在本题环境观测 Python 不可用、模型选择 Node，以及订单汇总和工作簿是否与独立参考相符 |
| INT-05、INT-01 | 在本题工作区验证技能调用、文件和工作台预览，或核对真实专家团两次委派的父子关系 |
| MEM-01、MEM-03 | 在隔离的记忆存储中核对自动写回或关闭自动生成，检查新会话是否得到指定签名 |
| MOD-07 | 在目标引擎上观察实际压缩和续接，对本次压缩前后回答的 14 个账本字段分别评分 |

在项目根目录运行以下命令可单独复测这 7 题。保持指定 checkout 的 dev 客户端已登录。调用真实模型的用例通过该客户端的模型代理。隔离用例使用本机测试文件和随客户端提供的运行时。

```powershell
& '.\一键测试.cmd' --case BND-SES-03,BND-OPS-02,INT-05,INT-01,MEM-01,MEM-03,MOD-07
```

配置也可单选用例。若将 `datasetRoot` 切到全量目录，还可选择 SES-01、FIL-01、FIL-02、FIL-03。

迟到事件从客户端渲染端事件处理入口注入。订单降级题向模型提供本次 Python 故障的探测结果，由模型选择运行时并生成受限 SQL，Node 进程运行转换，另一个进程独立解析 XLSX 做全量核对。记忆专项为每题创建隔离账号目录和引擎，单独验收写入、新会话首次模型请求、工具读取和实际答复。交互题使用本题注册的工作区；测试工作区内定义的角色和账号已安装的专家团分别记录。

常规可执行题在本题草稿里选择「完全访问权限」，两道审批题使用默认权限并限定测试夹具。OPS 的 XLSX 和 DOCX 校验可用产品随包或 `pythonPath` 指定的 Python 3；证据不足的语义项和实际排版页数会列为待核验。

## 会话与交付恢复

| 用例 | 执行入口与通过条件 |
| --- | --- |
| `SES-STOP-MATRIX` | 在停止后、下一轮开始后和下一轮结束后回放旧帧，核对旧正文、新轮代次和工作区隔离。 |
| `SES-LEASE-RESTART` | 重启隔离服务，通过产品 HTTP 客户端验证旧租约 409 和新租约读回原快照。 |
| `SES-SSE-LOCAL` | 回环 HTTP 分别制造 EOF 和 TCP reset，经 SDK 解码和渲染层快照对账核对正文、待办及终态。 |
| `WS-ABA-LIVE` | 用真实桌面运行隔离任务，确认切到 B 时 A 仍活动，返回 A 时核对原助手正文。 |
| `SES-RELOAD-LIVE` | 在新建会话用 Coder 种子接口保存两轮合成消息，通过真实刷新核对两个原助手 ID、校验值及重复项。 |
| `SES-SSE-LIVE` | 建立目标工作区的真实 SSE 后定向断流，记录新连接、原轮终态和界面恢复。缺少初始连接时标记条件未触发。 |
| `FILE-RETRY-PARTIAL` | 制造两个附件一成一败后重试，核对路径复用、顺序、字节和重复文件。 |
| `FILE-OUTBOX-COLLISION` | 并发登记同一目标，记录真实回执、竞争失败和哈希。串行及不同目录同名并发作为对照。 |
| `FILE-DELIVERY-HTTP` | 验证同一产物的登记、预览和按 ID 下载字节。 |
| `FILE-DESKTOP-E2E` | 从工作台上传合成附件，关联模型读写与产物登记，在桌面预览、下载后同会话续问。 |
| `MEM-FIRST-REQUEST` | 严格检查首个 SDK 请求的 system 是否包含已保存账号记忆，结合实际读存储记录和正对照。 |
| `MEM-ACCOUNT-ISOLATION` | 核对整理写回、关闭生成、删除、切账号，以及上一账号迟到写回的隔离。 |

恢复用例的定义随本项目提供，夹具在各自的运行目录内生成。报告记录原数据集和恢复清单的指纹。`--suite local-recovery` 只运行 8 条隔离用例，无需登录、CDP 或外部数据集。`--suite recovery` 包含上述 12 条，需要已登录的测试窗口来执行 4 条真实桌面用例。两种入口均可用 `--case` 追加原用例。隔离用例使用被测工作树随附的 Bun。

```powershell
node src/main.mjs --suite local-recovery --client-root "D:/path/to/MobileWork/client"
node src/main.mjs --suite recovery --client-root "D:/path/to/MobileWork/client" --cdp http://127.0.0.1:9237
```

以测试窗口实际开放的本机端口为准。桌面运行时要求测试窗口空闲，以独立工作区录制真实链路。报告分别记录条件未触发、环境受阻和业务断言失败。已知缺陷仍按严格断言失败，修复后可以用相同用例重新验收。

## 按模块、链路或全部自测

[链路验收基线](docs/chain-baseline.md)登记工作区、会话、模型、Agent Loop、HITL、附件产物、记忆和遥测 8 个模块。每条链路有版本、时序检查点、必测用例、证据范围及优化指标。相同用例被多个链路引用时，一次运行只采集一份收据。

| 入口 | 执行范围 |
| --- | --- |
| `--list` | 查看模块、链路 ID 和基线版本。 |
| `--module ws` | 运行工作区模块的登记租约和切换链路。可重复传入或用逗号指定多个模块。 |
| `--chain session-recovery` | 运行一条链路并按检查点给出验收状态。 |
| `--chain full-session` | 真实桌面完整流程，使用同一会话核对首发、模型工具、产物预览与下载、续问及关联键。 |
| `--chain full-session-loopback` | 在隔离工作区、Coder 和确定性模型中走完整链，包含追问和按产物 ID 核对字节。 |
| `--all` | 运行默认配置和全部登记链路。 |
| `--all --local-only` | 执行登记为隔离环境的用例。需要真实环境的检查点在报告中标为未运行。 |

```powershell
$client = 'D:/path/to/MobileWork/client'
node src/main.mjs --module file --local-only --client-root $client
node src/main.mjs --chain full-session-loopback --local-only --client-root $client
node src/main.mjs --module ws --client-root $client --cdp http://127.0.0.1:9237
node src/main.mjs --chain workspace-runtime --client-root $client
node src/main.mjs --all --plan --client-root $client
```

先保存优化前的 `run.json`，之后在同一验收范围复跑，加 `--compare <基线运行目录>` 对照。程序检查链路和数据指纹、用例选择、运行范围及操作系统。报告列出检查点状态变化，并对两次均通过且证据齐全的同一用例给出单次耗时差值。产品代码或工作树可随优化变化。验收条件变化时更新链路版本，并重新采集基线。

先看模块和链路的「流程」与「结果验收」两列，再沿本轮最早未通过的检查点打开证据用例。隔离运行时，未执行的桌面检查点仍列在完整链路中，本轮首个问题只在所选范围内查找。默认退出码按流程判断，`--strict` 才把验收也作为退出条件。

`run.json` 的 `flowMetrics` 记录逐轮实测耗时、数据来源、缺测原因、工具调用和原始模型用量。报告分开列出发送至 204、首次可见正文、引擎终态和终态后的桌面读回，同一通道的 P50、P95 附带样本数。`--compare` 增加同用例、同回合、同通道、同测量来源的分阶段差值，真实桌面对照还要求前端构建类型相同。界面没发生的操作和未观测到的时间点保留缺测记录。

对账报告会保留原始用例收据和最早未通过的必测检查点。`--local-only` 的退出码反映选中的隔离用例和检查点，报告同时保留完整链路状态及未运行的真实桌面步骤。真实桌面验收需要空闲且可读的窗口，可以先运行 `--probe`。

会话续问和附件用例可用本轮的 HTTP 受理记录、持久化引擎终态及工具回执独立评分。报告保留引擎核验和桌面读回各自的结果，严格桌面验收继续要求原轮界面和必要的响应操作 ID。

## 结果存在哪里

每次运行有独立目录，逐轮写盘。相同输出位置重复运行会新增一份记录。配置可将结果直接放在其他磁盘。

| 文件 | 内容 |
| --- | --- |
| `报告.md`、`run.json` | 每题的流程状态、结果验收及各自的原因，以及业务结果、证据完整性和耗时。批次记录包含数据集指纹、本地 checkout 信息、已连接窗口信息和采集统计。 |
| `cases/<ID>/job.json`、`case.json` | 用例原文、每轮提示、执行编号、素材路径及指纹。 |
| `cases/<ID>/result.json` | 输入、实际回复、界面可见回复、会话与消息 ID、工具调用、审批或工作区事件、错误、逐轮耗时、首段可见耗时、可得的 token 用量和业务断言。首段可见耗时按脚本首次观察到界面正文计时。 |
| `cases/<ID>/turns/*-engine.json` | 以本题用户消息及助手父消息关联的引擎回执。可核对模型返回的文字和工具输入、输出、状态、错误。逐轮结果中的工具预览可截断，回执文件保留脱敏后的完整工具内容。 |
| `events.ndjson`、`cases/<ID>/trace-index.json` | 逐行事件时间线及逐题标识索引。可以从用例追到请求、会话、消息、工具和已观察到的模型或 trace 标识。失败时还会记录渲染端状态；能明确识别本题会话时才保存失败截图。 |
| `backend.ndjson`、`capture-stats.json` | 采集器自动查找 dev 的模型与引擎 trace registry，也可通过 `logFiles` 指定额外的 UTF-8 NDJSON 文件。正常收尾时只导出本次运行新增、能按真实标识关联的记录；统计中可查来源、缺失和采集错误。 |
| `cases/<ID>/workspace/output/` | 被测端实际写出的交付物；与结果里的产物记录一起核查。 |

报告分别记录流程是否完成和结果是否通过验收。`flowStatus` 与逐题结果的 `status` 一致，`verificationStatus` 在业务通过、所需证据齐全且没有待人工复核时为 `passed`，业务断言失败时为 `failed`，其余情况为 `unverified`。`run.json` 的 `counts` 汇总 `flowCompleted`、`verificationPassed`、`verificationFailed` 和 `verificationUnverified`。出现迟到确认时，`flowRecovery` 保留原超时与补读记录。

产品未返回的操作 ID、模型调用 ID、span 或 token 会记录为缺失，CDP 请求号单独记录。若 dev 实例使用自定义 Electron 用户目录，可在配置中指定 `electronUserData` 的绝对路径，或用 `logFiles` 直接列出对应后台日志文件。

会话提交的操作凭据来自工作区服务 204 响应中的 `X-MW-Operation-Id`。会话模块覆盖同一消息重试复用 ID、下一轮使用新 ID 和旧请求兼容；桌面及回环全链路分别核对首发和续问的响应 ID、会话与原用户消息。专家团专项将直连提交回执与持久化的同一用户消息核对后保存。

## 常用命令

以下命令均在项目根目录运行。

```powershell
# 准备素材和计划，生成报告，无需连接客户端
node src/main.mjs --plan

# 只检查 dev 窗口、登录状态和服务连接，不发送测试消息
node src/main.mjs --probe

# 只跑同会话续问，使用自定义输出位置
node src/main.mjs --case SES-02 --output "D:/myCode/mw/eval-runs"

# 同时要求流程完成、业务通过和证据齐全
node src/main.mjs --case SES-02 --strict

# 跑一组工作区往返与审批
node src/main.mjs --case INT-04,INT-02,INT-03

# 使用不同环境的配置
node src/main.mjs --config "D:/mw-test/config.local.json"
```

默认退出码按所选用例的流程状态判断。退出码 0 表示计划或连接检查成功，或本轮所选流程全部完成。业务失败、待核验和采集异常记录在报告中。使用 `--strict` 时，还要求所选范围的结果验收全部通过且采集无异常。流程未完成、指定基线不可比较或严格模式验收未通过时返回 2。命令或配置错误返回 1。每次运行从终端第一行即可找到当前输出目录。

## 验证项目本身

`node --test` 执行准备、评分、采集、互斥和异常落盘测试。若提供 `MOBILEWORK_EVAL_TEST_ELECTRON`（本机 Electron 可执行文件的绝对路径），还会打开受控测试窗口，以真实 CDP/DOM 执行两轮 SES-02，核对发送、回复、回执和报告。受控应用的成绩只用于验证测试项目链路；真实 dev 客户端的结果应查看对应实跑目录。
