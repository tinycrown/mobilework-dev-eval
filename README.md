# MobileWork dev 客户端自动化测试

在 Windows / macOS / Linux 上连接已经打开的 MobileWork dev 客户端，按配置顺序执行自动化测试、资源采集与性能基线对比，并在指定目录生成报告。默认使用公众版产品目录和本机精选数据集。项目自带 UI 驱动、性能采样与采集代码，运行需要 Node.js 22.15+。

## 1.3 桌面回归与模型对照

```powershell
node src/main.mjs --config config.coverage-100.json --case FIL-01 --model "DeepSeek-V4.1-Flash-1017"
node src/main.mjs --config config.coverage-100.json --case FIL-01 --model "GLM-V5.3-Flash"
```

普通桌面发题使用 `--model` 或配置项 `desktopModel` 指定界面中的完整名称。省略时沿用客户端选择。切换会改变窗口当前选项。每轮核对菜单及提交前状态，找不到唯一可用项就不发题。模型参数只适用于走桌面编辑器的回合。检查 `run.json → desktopDiagnostics.turns[].model` 中的菜单选择、请求模型和引擎步骤实际模型。选定模型与实际模型不符或缺少实际模型时，不计严格通过。对照模型不同时保留各自数值，停止计算版本提速。

- 读回。已关联受理回执的用户消息、终态正文和迟到确认允许同一条 CDP 读指令在 5 秒后继续返回，单次上限 35 秒，受用例和结算的取消信号约束。只有原路由和本轮消息符合时才采用。慢读记录在 `turn.slow_dom_reads`，普通用户与终态探针的脚本发出、页面执行、返回耗时在 `turn.dom_read_probes`。其中发出至执行包含传递和排队，不能独立认定为 React 耗时。
- 时间口径。`turn.transcript_timing` 只记录精确关联的正文节点、可见布局帧与消息 ID。浏览器绘制时间不可由此直接得到。流式正文可以早于引擎 stop 出现。原有 `first_visible_observed_at` 保留脚本首次读到正文的含义。迟到回查不回填不存在的早期时间。
- 投递。只有服务实际返回且归属正确的操作 ID 才满足严格验收。版本信息与响应头观测一并列在 `desktopDiagnostics.operationHeader`，缺失、未采全、冲突分开。请求 ID 和会话 ID 均不能替代操作 ID。
- 模型。收尾阶段从当前桌面绑定账号的 Coder worker 日志读取 build 主调用，限定会话、用户消息、请求 ID 和唯一引擎步骤。用 `modelStreams.samples` 查看逐请求记录，`desktopDiagnostics.models` 查看各模型汇总。首包为 SDK 记录，首片段是 TTFT 近似值，首推理、首正文另计。工具启动偏差以 SDK 完成时间为起点，负差表示重叠，额外等待按 0 计。无日志、无唯一匹配或无工具时相应值为空。工具专项、子会话、标题调用和供应商内部计时不纳入此项。

### MW-31 至 MW-39 证据回归

```powershell
node scripts/check-recent.mjs --run "运行目录/run.json" --out "专项检查.json"
node scripts/check-recent.mjs --send "分段/breakdown.json" --readback "观测/read1-summary.json" --evidence "核验证据" --limits "limits.json"
```

四个输入参数均可重复使用。命令只读历史证据，不启动客户端。省略 `--out` 时输出到标准输出，指定时只创建新文件。只传 `--run` 不能覆盖所有专项。

| 问题 | 输入与指标 |
|---|---|
| MW-31 | 首发记录或 `--send`。建会话响应正文结束到第 3 步 |
| MW-32 | `--send` 的 permission。申请到渲染端、渲染端到 POST、POST 到 worker 确认 |
| MW-33 | `--evidence` 内 09-*.csv。注销时剩余实例、释放后重建数 |
| MW-34 | 15-*.csv 的轻量与全量配对。上游次数及响应字节。仅有 CDP 时只能看到下游流量 |
| MW-35 | 首发记录或 `--send`。受理至第 5 步、首次快照耗时。分段实验取控制器 accept 标记，日常采集取 CDP 的 204 |
| MW-36 | 17-*.csv。常规分片与突发分片的 IPC 字节、进入工具及下一请求的时间 |
| MW-37 | 09-*.csv。注销后观察时长及 Git 查询计数增量 |
| MW-38 | 17-*.csv。相同输入及分片下 Coder 与 SDK 解析字符和耗时 |
| MW-39 | 桌面结果或 `--readback`。引擎终态至 DOM、DOM 至脚本确认 |

`--evidence` 使用原专项导出的单标签加纯数字 CSV。基线和控制组要按分片数、文件大小、计时起点、客户端、模型与环境分别比较。常规跑批不模拟注销后强制回收、上游代理、审批内部事件或大分片压力实验。缺少专项输入时标为 `insufficient`。

默认只给实测数值。可以自行设定上限，例如 `{"MW-33":{"rebuilt":0},"MW-37":{"branch":0,"head":0,"identity":0}}`。字段见 `src/recent-regressions.mjs`。指定的专项只要有完整样本超限，命令退出码为 1。指定的专项证据不足或部分缺测时为 2。未设上限的指标只有观测意义，退出码 0 不能作为缺陷关闭依据。

## 表格驱动的页面测试

在项目根目录运行 `npm run steps`。PowerShell 可用 `npm.cmd` 透传参数。该入口独立于 `joint` 和常规桌面跑批，不会扫描本机文件或自动打开表中链接。

```powershell
# 先预览整张表。省略 --sheet 时读取 Excel 第一张表
npm.cmd run steps -- --input "D:\测试用例.xlsx" --sheet "用例" --plan

# 执行已匹配的用例。仓库自带两条可运行示例
npm.cmd run steps -- --input "examples/steps/批量管理.csv" --run

# 5164 的原始记录标了无需自动化，只有显式指定编号和覆盖标记才会执行
npm.cmd run steps -- --input examples/steps/5164.md --case 5164 --include-manual --run
```

- 支持本地 XLSX、UTF-8 CSV、TSV 和 Markdown 表格。读取需要 Python 3，XLSX 另需 `openpyxl`。一行一个用例，推荐表头为「用例编号、用例标题、模块、前置条件、操作步骤、预期结果、是否自动化」。顺序不限，步骤和预期按相同编号分行，也可用 `<br>`。无表头导出按 [5164 的原始列序](examples/steps/5164.md) 读取。编号保留字母、数字、连字符和下划线，重复或非法编号会停止导入。
- 默认只预览。可重复传 `--case` 筛选多条。「无需自动化」按标记跳过。未适配的模块、动作、预期及前置条件进入待映射清单，整条不执行。脚本只运行已注册的操作，不执行公式或表格中的代码。
- 当前覆盖定时任务批量管理。执行时从 `config.json` 的 `clientRoot` 构建真实页面组件，也可用 `--client-root` 指定其他已安装依赖的兼容客户端源码目录。使用该目录的 Electron、Vite/esbuild 和 Tailwind，在隔离窗口中模拟已登录账号及三条定时任务（两个启用、一个暂停）。每条用例重新建窗，检查勾选、全选、按钮状态、二次确认、取消与退出清空。删除只查看提示并取消。未连接真实账号、后台调度、IPC 或任务数据库。
- 每次在 `runs/steps-*/` 生成独立目录，支持 `--output` 指定父目录。查看 `plan.json`、`run.json`、`报告.md` 及 `cases/case-编号/` 下的逐步快照和截图。流程完成和断言通过分别记录，功能、外观和文案也分开统计。执行时返回码 0 表示所有已执行用例通过且无待映射项，1 表示有断言失败、未映射或无可执行用例，2 表示输入或运行环境受阻。
- 扩展其他模块时，在 `src/step-plan.mjs` 加入适配规则和前置状态校验，在 `src/step-fixture.mjs` 准备隔离页面，再按 `src/step-batch.mjs` 的方式实现操作与断言并注册至 `scripts/steps-electron.cjs`。用 `node --test test/steps.test.mjs` 复测导入。设置 `MOBILEWORK_EVAL_TEST_ELECTRON` 为 Electron 可执行文件路径可同时跑双用例回归。

## 离线复评

在自测项目根目录运行以下命令，输入可用本机可信的 `run.json` 或已经去重的合并进度 Markdown 表。请保留原始目录结构、工作区、回合记录和批次网络轨迹。

```sh
npm run rescore -- --index "runs/<批次>/run.json"
npm run rescore -- --index "runs/<续跑目录>/95题合并进度.md" --out "runs/<续跑目录>/离线复评"
```

输出新目录中的 `离线复评.md` 与 `rescore.json`。已有输出目录会被拒绝。只核验已完成题，保留原结算和原始分数。回放不会发题、改写产物、执行模型生成的脚本或启动官方 WorkBuddy 评分器。Office 解析需要本机 Python 3。时间戳目录的产物只按同一用户轮的唯一成功交付回执查找，历史补读还要核对文件指纹。缺少有效响应头操作编号时，匹配的 HTTP 204 可参与首发计时，严格操作回执继续记缺。

取消专项 `WB-QUESTION-02` 不沿用普通追问首选项。自动模式仅对本题工作区、会话、消息、问题与工具调用均已核对的待办发起一次协议拒绝。协议拒绝单独留痕，不代表点击界面取消按钮。手动模式不代答。

## 首发与启动专项

一键测试、`npm run joint` 和模块、链路入口的普通桌面首发会自动记录进度、提交、首次快照与可关联的 Coder 实例。运行 `npm run perf:all` 可预览四个专项。带参数时在 Windows PowerShell 中使用 `npm.cmd`。

| 入口 | 执行范围 |
| --- | --- |
| `npm.cmd run joint -- --perf` | 联合业务用例和资源采样，保留常规首发指标 |
| `npm.cmd run perf:send -- --qa-dir "$q"` | 专用窗口 0、10、30、60 档首发与独立 Coder 路径对照 |
| `npm.cmd run perf:boot -- --resources "$resources"` | Windows 组件冷解压、复用、标记和文件写入对照 |
| `npm.cmd run perf:all -- --qa-dir "$q" --resources "$resources"` | 串行执行上述四个性能专项 |

实机首发专项默认发出 20 次真实请求，仅限隔离的 QA 窗口。普通跑批不会额外发题或重解组件。[环境准备、离线回放、对比与验收口径](docs/发送与解压专项.md)

## 环境准备（Windows / macOS / Linux）

Linux 启动入口默认选择 prod，先核对本机沙箱服务与端口。安装提示、目录结构和桌面批次恢复规则见 [Linux 自测说明](docs/linux-start.md)。

### 客户端与 Coder 版本

仓库内的 `config.json`、`config.joint-22.json` 和 `config.coverage-100.json` 默认指向 `../../MobileWork/pubilc/client_pubilc/release/client`。可用 `--client-root` 覆盖。启动、探活和跑批时应选择同一目录。已解压的 Linux 包可以继续使用包内的 `clientRoot`。

独立启动本地 Coder 前，脚本核对引擎归档和已安装的版本。提供 `hasStaleDependencies` 的客户端还会按自身规则检查安装摘要，防止同版本重新打包后误用旧依赖。检查不通过时用例受阻，脚本不会自行删除或重装。关闭目标客户端后，在该客户端根目录执行 `node vendor/mobile-coder-runtime/setup.mjs` 再复测。

隔离引擎回执中的 `installation` 取值有 `inputs-verified`（安装输入一致）、`version-only`（旧客户端无摘要接口）和 `external`（复用运行中的引擎）。`archive_sha256` 标识目标归档，单凭该值无法证明运行中进程加载了这份归档。

桌面驱动兼容独立附件标签和新版 Lexical 内嵌附件。新版只在本轮附件 ID、文件对象和编辑器结构都匹配后提取正文，保留空行与尾换行。遇到同名替换、陌生节点或已有草稿时保留现场。要在本机验证真实编辑器，可将 `MOBILEWORK_EVAL_TEST_ELECTRON` 设为 Electron 可执行文件路径，再运行 `node --test test/composer-attachments.test.mjs`。该测试使用隔离窗口和本地模拟发送按钮。

### 依赖清单
- **Node.js `>= 22.15.0`**（客户端推荐 **Node 24 LTS**）。
- **pnpm `11.4.0`**（客户端强制使用 pnpm）。
- **Bun `>= 1.3.14`**（客户端内嵌引擎与服务端运行依赖；Linux 下低于 1.3.14 存在 `fs.watch` 缺陷；Windows 也可自动复用客户端 `sidecars/bun.exe`）。
- **Python 3 + `openpyxl`**（供 `office_audit.py` 产物核验与 WorkBuddy 适配器使用；Windows 也可自动复用客户端 `sidecars/python/python.exe`）。
- **系统网络探测工具**：Windows 自带 `netstat.exe`；macOS 自带 `lsof`/`ps`；Linux 需 `ss`（`iproute2`）或 `lsof`、`ps`（`procps`）。
- **Coder 引擎**使用客户端内嵌的 `vendor/mobile-coder-runtime`（`@mobile-coder/engine` + Bun），无需安装外部 `opencode` CLI。

### 一键先查后装脚本
所有三端脚本均**先检查基础工具/版本/目录是否已满足，满足即跳过**；加 `--check-only`（Windows 为 `-CheckOnly`）可仅做环境体检不执行安装：

```bash
# Linux（支持 apt / pacman / dnf）
bash scripts/setup-linux.sh --check-only
bash scripts/setup-linux.sh --client-root /path/to/MW-V1.0.1 --dataset-root /path/to/MobileWork-联合基线-v1.0-24题

# macOS
bash scripts/setup-mac.sh --check-only
bash scripts/setup-mac.sh --client-root /path/to/MW-V1.0.1 --dataset-root /path/to/MobileWork-联合基线-v1.0-24题
```

```powershell
# Windows（PowerShell 5.1+）
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -CheckOnly
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -ClientRoot "D:\path\MW-V1.0.1" -DatasetRoot "D:\path\MobileWork-联合基线-v1.0-24题"
```

> 跨平台说明：常规 22 题联合集（`npm run joint`）、性能/资源采样（`--perf`）与 `--compare` 均支持 Windows / macOS / Linux（Linux 直接读 `/proc`，macOS 用 `ps`/`lsof`，Windows 用常驻 PowerShell）；仅 `FILE-DESKTOP-E2E` 专项操控 Windows 原生「另存为」弹窗，在 macOS/Linux 上可跳过。

## 第一次使用

1. 打开 [config.json](config.json)，确认 `clientRoot` 指向要测的客户端源码，`datasetRoot` 指向含 `catalog.jsonl` 的数据集，`outputDir` 指向希望存放结果的目录。默认输出为项目下的 `runs/`。相对路径以配置文件所在目录为基准。
2. 如果现有 dev 客户端已经开放 `http://127.0.0.1:9223`，直接使用它。常规 `pnpm dev` 启动时没有打开调试端口的，需要在下次启动时用 [启动可测试的Dev.cmd](启动可测试的Dev.cmd)。此入口在配置的产品目录运行 `pnpm dev`，传入产品支持的本机调试开关，保留现有登录资料和环境选择。需要产品 checkout 的开发依赖、pnpm 和 Bun 已就绪。启动脚本也可使用产品已准备好的 sidecars Bun。
3. 登录测试账号，进入工作台，双击 [一键测试.cmd](一键测试.cmd)。脚本也可在设定时限内等待登录。每题创建独立的测试工作区和会话；审批题点击对应的「允许一次」或「拒绝」。结束后打开终端显示的 `报告.md`。

默认等待连接 45 秒、等待登录 180 秒，可用 `connectTimeoutMs`、`loginTimeoutMs` 调整。`cdpUrl` 只接受带端口的本机地址。使用已有窗口时，脚本会先核对 dev 页面和 MobileWork 桌面桥，结束时断开调试连接，保留客户端与本轮文件。测试期间请把这个窗口留给脚本操作。

工作区清理只取消登记，不删除目录中的测试文件。启动时，交互终端会询问是否清理当前 `outputDir` 下能够从历史报告和用例结果核实的登记。非交互终端默认保留历史登记。使用 `--clean-workspaces` 可自动确认启动清理，`--keep-workspaces` 同时关闭启动清理和周期清理。

默认每完成 2 个桌面用例，脚本在下一道可运行的桌面题启动前检查是否允许清理。仅处理本批新建、身份和真实路径匹配、已完成且无未结算提交的工作区。启动时保留的历史登记不会被周期清理。用 `--clean-workspace-every N` 或 `cleanWorkspaceEvery` 调整间隔，`0` 仅关闭周期清理。间隔按完成的用例计数，双工作区用例可能创建两个登记。末题或停批时保留现场。

登记移除后，报告会单列工作区 SSE 请求的变化。需要确认 HTTP/1.1 连接是否归还时，在独立 QA 窗口加 `--cleanup-netlog`。详见[连接占用和回收验证](docs/workspace-sse.md)。普通周期清理不刷新页面。若发题受阻，只有核实未提交、没有待发内容且窗口仍属于原测试后才尝试一次页面恢复，证据见 `draft_cleanup` 和 `workspace_recovery`。该路径的连接结束不能算作周期清理的效果。

`run.json` 的 `workspaceCleanup` 和 `workspaceCleanupHistory` 分别记录启动与周期清理。移除和持久化均返回成功、重新获取列表也确认 ID 消失后才统计成功。未确认项留待复核。普通清理失败不影响业务评分或后续发题，登录身份或工作区服务变化时停止复用当前连接。

续问因传输故障在派发前结束时，脚本核对当前会话、客户端的失败轮标识及引擎记录，再点击对应的「重新发送」一次。报告记录原消息和重发回执，并核对引擎持久化的用户正文。已有受理回执时，脚本继续观察原消息。

要用生产构建的前端执行桌面验收，可在关闭当前测试窗口后运行以下命令。前端与桌面使用同一个 `MOBILEWORK_ENV`，默认与产品 dev 启动一致。`PORT` 是前端端口，默认 5173。`--config` 可指向专用测试配置。同一登录档案需要沿用之前的前端端口。

```powershell
$env:MOBILEWORK_ENV = 'prod'
& '.\启动可测试的Dev.cmd' --compiled-renderer
```

客户端就绪后，用 `node src/main.mjs --case FIL-21` 复测三附件链路。`run.json` 中的 `target.rendererBundle` 记录实际连接的前端类型。

## 跑哪些题

### 基础 13 题与 WorkBuddy 9 题

运行 `node src/main.mjs --config config.joint-22.json --plan` 先检查联合清单和输入准备情况，运行 `npm run joint` 启动实际测试。专用入口读取 [config.joint-22.json](config.joint-22.json)，保留压缩题 `MOD-07`，排除个人记忆专项 `MEM-01`、`MEM-03`。原一键入口仍读取 [config.json](config.json)。联合测试只需使用专用入口，不用加 `--all`。

请按本机布局核对联合配置里的客户端目录和联合基线数据集目录。数据集应含 `catalog.jsonl` 及 `workbuddy/adapter.py`。客户端、数据集和官方评分环境需单独准备。计划成功仅表示题目准备就绪。联合配置开启普通审批辅助接管，每个符合条件的失败审批最多接管一次，保留自动审批失败证据。脚本不代点沙箱审批。

### 桌面追问

桌面测试默认启用 `--question-mode first`。对本题会话当前用户轮触发的普通追问，脚本逐页选择第一个选项。单选由客户端自动前进，多选仅勾选首项后点发送。自由输入、已有人填写、待办身份或题面无法核实时不会代答。混合问卷含无选项题时整组留给人工。设置 `"questionMode": "manual"` 或 `--question-mode manual` 可关闭自动答题。

两种模式均从首次观测到追问工具起独立计时，默认每次调用 60 秒。翻页、轮询不重置时限，下一次追问重新计时。可用 `questionTimeoutSeconds` 或 `--question-timeout-seconds 120` 调整，命令行优先。用例自身时限先到时仍按用例超时处理。

超过追问时限记录 `QUESTION_INPUT_TIMEOUT`。脚本只在能核对原轮、待办及卡片且未发现人工输入或已提交应答时尝试停止一次。确认原轮终态、待办清除且界面清卡后才允许切题，无法确认时保留切题保护。超时用例不会因清理成功改判通过。可在 `result.json` 查看 `question_timeout` 和 `question_cleanup`。

`报告.md` 的「桌面追问」及 `result.json` 的 `turns[].question_events` 记录选项序号、工具终态和 HTTP 回执。仅在本轮提交的答案摘要与各题首项吻合、请求返回 200、工具完成时确认自动应答。该策略可能改变业务输出，跨批比较时请保持 `run.json` 的 `questionMode` 相同。

### 原默认清单

默认 `caseIds` 包含精选基础 15 题和恢复专项 12 题。以下 8 条精选题用客户端工作台执行。

| 范围 | 用例 |
| --- | --- |
| 会话和文件 | SES-02 同一会话两轮续问，FIL-21 三种附件同轮上传和回答 |
| 工具与产物 | OPS-C09 执行订单清洗并核对产物，OPS-C03 长材料事实核对（复盘主动给出压力附件条数或总金额时，按原附件核验），OPS-C20 三轮修订与最终文档 |
| 跨模块交互 | INT-04 运行中切换工作区并返回，INT-02 允许一次，INT-03 拒绝读取 |

另 7 条有专项执行入口。执行结果中的 `special.scope` 描述实际运行的层级，`special.checks` 列出逐项验收，`special.artifacts` 给出本题证据文件的相对路径。驱动缺少账号能力、未观察到指定事件或业务断言失败的原因写入本题记录。

这 7 条的专项驱动随一键入口加载。记忆和压缩用例使用自测项目内的 `src/engine-connection.mjs`，从 `clientRoot` 指定的客户端加载 Coder 运行时。需要 Bun、已安装的引擎依赖和可用的本机沙箱。隔离存储和 Bun 转译缓存写入证据目录，真实模型请求走已登录的桌面客户端代理。连接器支持工作树外的绝对路径端口文件，拒绝健康检查重定向、非成功 HTTP 状态和未登记的模型供应商。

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

## 提交、恢复与切题

- 主用例超时后，脚本在有界时间内继续核对原请求。补结算默认只读，无需重发。原提交、会话、用户轮、工具和当前界面都能匹配，并已观察到客户端自动放行失败时，`--approval-assist` 可对同一张普通审批卡点击一次“允许一次”。切走页面、重新绑定失败、沙箱审批或申请归属不明时不会代点。接管后即使交付成功，严格验收也保留失败。
- 补结算期间的 Shell 审批和包含空片段的 Shell 审批都要求独立检查原命令。仅支持用受限 PowerShell 语法读取本题已声明并已生成的产物、解析 JSON、统计字符和输出字段。不能验证时保留原因。客户端的放行回执全部被取消且卡片仍挂起时，脚本重新核对原工具与唯一待办，只清理确认属于本题的挂起会话。详见 `turn.late_approvals`、`approval_assists` 和 `approval_cleanup`。

- 在本题新建工作区首次打开权限选择器时，脚本只识别产品欢迎指引和对应的跳过确认，取消勾选“不再提示”后退出。其他弹窗继续阻止权限切换。
- 续问在派发前失败时，脚本最多点击一次本题的重发按钮。重发后若新失败卡片仍在，间隔至少两秒再次核对原会话和 HTTP 记录。确认两次都未派发时记录 `DESKTOP_RESEND_NOT_DISPATCHED`。有提交迹象或记录冲突时继续跟踪或暂停切题。
- 引擎恢复轮将原始 HTTP 回执绑定到 `submitted_message_id`，用 `messageID` 追踪后续回复。原错误和恢复快照分别保存。业务内容可单独通过，严格验收保留原始错误。
- INT-02 和 INT-03 在使用默认时限且已收到 204 的情况下，如果到期时本轮唯一的子任务在最近 60 秒内才开始运行，最多追加一次 60 秒。报告和用例文件记录 `approval_grace`。用户或数据集指定的时限始终优先。

## 性能复测

编译版首发采集分别检查步骤 1～5 和首次快照。在 `result.json` 中查看 `first_send_probe.snapshotStatus`。只有 `observed` 表示步骤 4 内有完整且唯一的快照起止证据。快照位置不明确时仍保留能确认的步骤，缺失耗时不计为零。

Windows x64 可按需在桌面用例加 `--worker-perf`（配置项 `workerPerf: true`），独立于常规 `--perf`。例如

```powershell
node src/main.mjs --config config.coverage-100.json --case OPS-C02,OPS-C04 --worker-perf --perf --keep-workspaces
```

- 采集器由一个常驻 Windows PowerShell 进程加载本地 C#，需要系统允许 Add-Type。按已核验的 Electron PID、创建时间和后代关系筛选候选，空闲约 100 ms 探测一次，进程出生后前 45 秒内约 50 ms 采样一次。仅保留本批会话、管理器 PID 和启动区间一致的记录。采集失败或平台不支持时不改变业务结果。
- `worker-samples.ndjson` 记录 epoch 毫秒、进程 CPU 时间（100 ns 单位）、周期数、缺页、进程读写计数/字节和最早存活线程的状态、优先级及切换次数。state 1/7 表示就绪或延迟就绪，2 表示运行，5 表示等待。ioPending 与 throttled 的 -1 表示未取得标志或无显式策略。状态样本比例不能换算为精确的调度等待毫秒。
- `worker-phases.json` 按会话和进程对齐启动到首日志、实例、插件、预热和 READY，marks 包含 SDK 记录的文件写入。启动耗时按管理器 spawn 日志计算。进程 I/O 含文件、设备和管道，不能将读字节直接解释为物理磁盘读取。相邻插件区间包含加载、注册及等待。少于两个样本时标记 insufficient_samples，比较时检查 observedMs、maxGapMs 和采样覆盖。报告只列摘要。

#### Windows 内核跟踪（可选）

仅用于 Windows 本机桌面普通题的首发窗口。用 `--worker-kernel` 或 `workerKernel: true` 同时开启 `--worker-perf`，默认关闭。仅录制控制器需要 Windows 管理员确认，客户端和自测程序保持原权限。

```sh
node src/main.mjs --config config.coverage-100.json --case OPS-C02,OPS-C04 --worker-kernel --perf --keep-workspaces
node scripts/analyze-worker-kernel.mjs "<本机批次目录>"
```

- 依赖 Windows Performance Recorder 和 Windows PowerShell。每批使用独立的录制名称，普通题首发前启动，每题录制最多 48 秒，单批上限 12 个窗口、40 分钟。不会停止其他录制。未授权、未覆盖或采集异常时查看 `run.json` 的 `workerKernel`，业务验收独立结算。
- 结算时用 .NET 6 SDK 和 Microsoft.Diagnostics.Tracing.TraceEvent 离线解码。本机已验证 VS 2022 Build Tools 的 `Common7/IDE/PrivateAssemblies`。也可将 `MW_EVAL_TRACEEVENT_DIR` 指向含 TraceEvent 与 FastSerialization DLL 的可信目录。解码环境缺失时仍可在装好依赖后用第二条命令重算，无需重发。旧批次没有 CPU 分组信息时仅在同一机器上加 `--local-topology`。
- `worker-kernel.json` 按进程、首个线程及阶段输出 CPU 栈（模块名 + 相对地址）、运行/就绪/等待时长、核分布、同机负载与文件热点。`worker-*-events.ndjson` 保存过滤后时间线（epoch 微秒），`worker-*-files.ndjson` 按文件和操作汇总（耗时微秒，路径标识含短哈希）。分类依据为系统 EfficiencyClass，需结合具体处理器型号解释。多处理器组不推断核型。
- 文件操作按 IRP 从开始匹配到结束，存在重叠。入口线程的 mainUnionMs 对区间取并集，mainOverlapMs 统计其与各调度状态的交集。文件区间不能作为额外等待加到总耗时上。丢事件、PID 复用、启动窗外、线程无法确认、无栈等情况需看覆盖标识。ETW 采样不等于逐指令计时。
- **隐私与空间**：WPR 会临时采集全系统元数据，可能包含其他进程路径和命令行。原始 `private-kernel/*.etl` 仅供本机分析，每题可能占用数 GB。分享时选择核验过的摘要，避免直接发送整个批次目录。

联合基线中的 OPS-C03 原题面可能没有写明复盘文件名。若该题的验收清单明确要求 `处置复盘.md`，驱动会在发题时补上这个交付要求。数据集原题面保存在 `case.json`，实际发题内容保存在 `job.json`，`run.json` 的 `promptAdjustments` 会记录补充内容。两次运行的交付要求有差异时，对比表只列原值。

```sh
node src/main.mjs --case OPS-C03 --approval-assist --perf --perf-interval 1000 --perf-cooldown 30,60
node src/main.mjs --case BND-SES-03 --perf --perf-interval 1000
```

按实际环境指定 `--config` 与 `--cdp`。对照旧批次时加 `--compare <上次运行目录>`。前两条命令分别需要桌面测试窗口和隔离回放夹具。

- 原始采样在 `resource-samples.ndjson`，按 `ts` 对齐。OS 和 CDP 独立计数，每个适用的采样时点只计一次。启动或点击期间可能缺样，报告保留实际覆盖率。纯隔离用例不采集外部桌面窗口。
- `performance.cases` 记录单题峰值与增量，`performance.stageAlignment` 按助手和工具时间窗汇总。超时后的样本沿用原题 ID，标记为 `late-settlement` 并单列。批末回落不进入业务期峰值。短任务可能只有一个样本，不能据此推断 CPU 占用或泄漏。
- 首轮回执与重试轮按消息、工具标识去重。未完成批次不判定总体提速、资源改善或 Token 降低。阶段缺样、重试回执缺失与环境差异需结合报告单独核对。

### 工作区轮询与普通审批的网络诊断

桌面采集默认额外保存 `network-timeline.ndjson`。它独立记录本机已识别的 API 路由、匿名源编号、工作区和审批标识、CDP 单调时钟、预检关联、连接及收发时序。保留历史工作区请求，但不把它们塞进用例待匹配队列。文件不保存请求头、原始 URL、参数或正文。运行结束生成 `network-analysis.json` 和报告分段表。单个输入文件超过 48 MiB 时仅保留原始时间线，采集异常单列。批次报告中的发送前耗时可能含预检、调度、建连与连接池等待。无响应时保留缺测，不能据此断定请求未到服务端。

会话消息 GET 返回 409 时，每批最多抽取三次本机小型 JSON 错误的已缓存响应，仅记录标准 MW 错误码及已知代际或身份错误码。读取不发起新的 HTTP 请求，未取得的原因保持未知。

如需复现工作区数量对照，请使用当前检出的 Electron 开发环境和已启动的同版本本地预览页。以下为 PowerShell 示例。预览端口、空闲 CDP 端口和输出目录按本机调整。专用进程在临时目录创建独立配置，不清理原工作区。测试会注册真实 QA 工作区并向模型发题。

```powershell
# 终端一。启动后确认专用 QA 窗口已登录、可见、无草稿
New-Item -ItemType Directory runs/network-lab
$env:MOBILEWORK_ENV='prod'
$env:MW_MOMA_DIRECT='1'
node scripts/start-network-qa.mjs runs/network-lab http://localhost:5191 9276 config.joint-22.json

# 终端二。只在独立 QA 窗口使用，启动 Chromium 连接池事件采集
node scripts/observe-sockets.mjs runs/network-lab

# 终端三。每批新建的当前题会计入下一档历史数
$lab='runs/network-lab'
foreach ($n in 0,10,30,60) {
  node scripts/network-ladder.mjs $lab seed $n
  if ($LASTEXITCODE) { throw '工作区数量或身份未确认' }
  node src/main.mjs --config "$lab/runtime.json" --case OPS-C03 --approval-assist --output "$lab/qa$n"
  if ($LASTEXITCODE) { throw '请检查当前批次报告' }
  node scripts/network-ladder.mjs $lab observe $n
  if ($LASTEXITCODE) { throw '只读探测未完成' }
}
node scripts/network-ladder.mjs $lab burst 60
New-Item -ItemType File "$lab/stop-tracing"
# 待终端二退出后，关闭专用 QA 窗口并汇总
node scripts/network-matrix.mjs $lab
```

每档保留一个默认工作区，历史数只统计起跑前的 QA。新增历史目录初始为空。每题结束后的 46 秒配对读比较渲染层与独立 Node 连接的 `GET /workspaces`。可选的 `burst` 只读实验固定最后一档的已注册工作区，交替改变同时发出的摘要查询数，报告 `valid` 标记受并发干扰或采样偏移过大的轮次。配对探测只用于定位，不能替代真实审批。

专用启动脚本从进程输出提取服务计时并自动配置 `networkServerLog`。仅以工作区、审批 ID 和唯一时间窗关联审批。当前采集器从启动到收到停止文件只录制一段 Chromium 轨迹，停止后统一导出。只对无丢失、路由与标识一致、连接 ID 一致且发送时间相差不超过 2 ms 的唯一记录合并。连接池等待区间从申请到绑定，可能含建连。只有 Chromium 的 `SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP` 事件算作命中同组连接数上限。`summary.json` 中的 `matched` 给出有效分母，缺测和未配对请求不能按零等待解释。

### 单题审批预检前耗时定位

只在独立 QA 环境中启动。联合采集和单独的 Socket 或主线程采集共用 Chromium 的录制通道，同一实例只开一个采集器。先按上例启动一个空目录的 QA 实例，再运行下列命令，替代上例中的终端二和终端三。需要 Electron 主进程采样时，启动命令和采集命令都追加 `--profile-main`。该选项仅用于专用开发进程，额外开启随机的本机回环调试端口，采集结束后关闭专用实例。默认不开启。

```powershell
# 终端二，先确认 60 个历史 QA 工作区就绪
$lab='runs/network-lab'
node scripts/network-ladder.mjs $lab seed 60
if ($LASTEXITCODE) { throw '工作区准备失败' }
node scripts/observe-sockets.mjs $lab --include-mainthread --profile-renderer --timeline "$lab/approval-input.ndjson"

# 终端三，等到 trace-ready.json 出现再发题
$lab='runs/network-lab'
if (!(Test-Path "$lab/trace-ready.json")) { throw '采集器尚未就绪' }
try {
  node src/main.mjs --config "$lab/runtime.json" --case OPS-C03 --approval-assist --output "$lab/qa60"
} finally {
  try {
    $files=@(Get-ChildItem "$lab/qa60/*/network-timeline.ndjson" -File)
    if ($files.Count -ne 1) { throw '需要唯一的本题时间线' }
    Copy-Item -LiteralPath $files[0].FullName -Destination "$lab/approval-input.ndjson"
  } finally { New-Item -ItemType File "$lab/stop-tracing" }
}
```

- 等终端二导出完成后再关窗口。`trace-session.json` 报告事件数、缓冲区峰值和丢失状态。默认容量 512 MiB，`--trace-buffer-mb` 可取 32–1024。满载、提前结束、首尾标记不匹配或导出超时均降级，不用相邻时段补齐。建议每道长任务单独录制，预先检查磁盘与可用内存。
- 核对 `mainthread-analysis.json` 中的 `timelineStatus`、`coverage.approvals` 和实际审批数。只将唯一配对的 POST → OPTIONS 区间与目标线程关联，窗内保留微秒级短任务，分线程独立计时。没有配对预检时不能报告该请求已覆盖。不同线程可并行，不能将忙碌时间相加。
- 可选的 `approval-profile.json`（渲染进程）和 `main-profile.json`（Electron 主进程）只保存对齐后的脱敏栈统计。核对 `clockAligned` 和各窗 `status`。占比按有效采样数计算，不能当作精确耗时。性能探针有额外开销，跨组比较需记录启用的选项。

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

报告「子任务回传与评分路径」列出独立观测，逐题记录保存在 `result.json` 的 `grading.observations`，批次汇总在 `run.json` 的 `cases[].observations`。这些观测不改写原有业务断言、官方成绩或退出码。

- INT-03 核对拒绝回执及子工具错误后，检查父工具收到的 `task_result`。空结果记为 `DENIAL_RETURN_EMPTY`，缺少完整返回结构则记为待核验。非空仅说明有内容，无法证明父回复准确。
- WorkBuddy 最终回复题优先检查评分根目录的 `final_answer.md`。根目录缺失时，只核对本轮会话唯一映射的时间戳目录和本轮写入或登记的绝对路径。错位时记录 `WB_OUTPUT_IN_SESSION`、相对路径、字节数和 SHA-256，原文件保留在原处。
- 网络健康单列窗口发起的 `GET /workspaces` 和 `prompt_async` 收到 204 后的 `ERR_ABORTED`。后者属于窗口取消数的子集，不能推断本轮是否完成。慢路由排除已识别的长连接，计数与最大耗时覆盖全部已计时响应。每条路由在 500 条以内按全部计时值计算 P50 和 P95，超过后从全程均匀蓄水池抽取 500 条估算。报告列出计时总数与实际样本数。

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

### 提交回执与原轮投递

`报告.md` 的「提交回执统计」和 `run.json` 的 `cases[].submissions` 分开记录投递、恢复状态和响应操作 ID。查看投递时请按回合核对，不要按 204 的次数计算题数。

- 工作区服务的 `X-MW-Operation-Id` 是严格回执依据。首发和续问应返回不同 ID，同一消息重试应复用原 ID。缺失、格式错误、采集不完整和冲突分别记录。脚本不会用请求头、`requestId`、`messageID` 或 `traceId` 补造响应操作 ID。
- 桌面端的 `responseReceived` 和 `responseReceivedExtraInfo` 均确认缺少操作 ID 时，只有唯一匹配本轮工作区、会话、原消息和提交请求的 204，且引擎已记录同一用户消息，才允许在本题期限内继续只读等待桌面回复。仍独立核对引擎终态、桌面正文和业务结果。缺少响应 ID 的回合不能通过严格回执验收。
- `X-MobileWork-Run-Recovery` 及旧名 `X-OpenWork-Run-Recovery` 需单独判读。`paused-*`、`stopped`、未知或冲突状态不计新投递，不触发重发。`reattached` 需核对原消息，单列为接回原轮，不计新提交耗时。
- 专家团直连请求使用 HTTP 响应头，并核对引擎持久化的原用户消息及提交内容。历史记录缺少实时绑定标记时，复评还需验证原始引擎快照的哈希及终态回复的父消息 ID。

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

发题前核对空白草稿、工作区 ID、本地目录和服务连接。当侧栏会话列表仍在加载时，脚本可通过同一工作区代理做一次只读引擎探活，收到健康响应后重新核对草稿绑定，再交给客户端完成首发准备。`renderer_workspace` 记录就绪来源、会话列表状态和探活结果。

工作区切换按两次侧栏动作和目标路由绑定核验，列表隔离另外采证。审批按原请求 ID、父子会话、工具调用和匹配的应答 HTTP 回执核验。提交操作 ID 仍取自 `prompt_async` 的 204 响应。预览和下载核验缺失时，报告保留已结束的轮次和同会话续问结果。

INT-02 和 INT-03 验证默认权限下的普通审批。内置 `read` 可能自动放行或委派给沙箱，`bash` 也可能委派给沙箱。脚本在本次用例工作区之外新建 `approval-fixture/.env.mobilework-qa.md`，文件仅含数据集中的模拟测试句，文件名用于命中 `read` 的显式询问规则。general 子任务通过内置 `read_document` 请求读取这一个 Markdown 文件。点击前再次核对文件内容、哈希、子调用和申请中的精确路径。未观察到匹配的普通审批或缺少点击回执时，该用例无法通过验收。

遇到暂时读不到消息或正文时，脚本按本题工作区、会话、原消息与 204 核对已受理请求。恢复只读取原回合，继续送下一轮前仍须确认已结束。普通多轮用例的默认时限按轮数累积，显式超时配置优先。批量执行可用 `--max-flow-errors <N>` 在累计 N 条失败、超时、受阻或前置条件未满足时停止启动后续用例。结果验收独立统计。

默认退出码按所选用例的流程状态判断。退出码 0 表示计划或连接检查成功，或本轮所选流程全部完成。业务失败、待核验和采集异常记录在报告中。使用 `--strict` 时，还要求所选范围的结果验收全部通过且采集无异常。流程未完成、指定基线不可比较或严格模式验收未通过时返回 2。命令或配置错误返回 1。每次运行从终端第一行即可找到当前输出目录。

## 验证项目本身

`npm test` 只运行 `test/*.test.mjs`，最多同时运行两个测试文件，减少多个 Electron 窗口启动时争用资源。若提供 `MOBILEWORK_EVAL_TEST_ELECTRON`（本机 Electron 可执行文件的绝对路径），还会打开受控测试窗口，以真实 CDP/DOM 执行两轮 SES-02，核对发送、回复、回执和报告。受控应用的成绩只用于验证测试项目链路。真实 dev 客户端的结果应查看对应实跑目录。
