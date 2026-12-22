# MW-12 工作区事件流与会话引用诊断

## 周期清理后验证连接占用

普通跑批自动统计本轮清理涉及的工作区 GET 事件流。默认完成两题，在第三道可执行桌面题启动前清理本批已结算的 QA 登记。只跑两题不会触发。配置中的 `cleanWorkspaces: false` 或 `cleanWorkspaceEvery: 0` 会关闭周期清理。

在已登录的独立 QA 窗口，使用与启动时相同的配置。将 `clientRoot`、`cdpUrl` 和用户目录对准该实例。下面的短批会在最后一题结束后继续观测 70 秒。

```sh
node src/main.mjs --config config.coverage-100.json --case FIL-01 --case FIL-02 --case SES-02 --cleanup-netlog --perf-cooldown 70
```

- 查看 `run.json` 的 `workspaceCleanupHistory[].receipts` 与 `sse`。前者记录 DELETE 时刻和列表复核，后者记录删除前、复核后、观测结束时已收到 200 的工作区流数量，以及复核后新建的流。仅覆盖本批 CDP 开始之后观测到的流，无法反推启动前已有连接总数。
- `--cleanup-netlog` 只在绑定的 electron-dev 或 mw-eval-ladder-* 测试目录开启，支持编译前端与 Vite。它使用一个 Chromium Tracing 会话和 128 MiB 缓冲，适合短批，不能与其他 Tracing 会话并用。只保存本地工作区事件流的连接绑定摘要 `cleanup-sockets.json`，不保存原始 NetLog。禁用、串接失败、丢帧或匹配不唯一时不得推断已归还。
- 所有已观测的流均要有请求结束和原绑定的 SOCKET_IN_USE 结束证据，才能判定连接已归还。全部在 DELETE 之前归还的记为 `released-before-cleanup`，用 `releaseBeforeDeleteMs` 表示提前量。至少有一条在 DELETE 时或之后归还的记为 `released`，以 `releaseFromDeleteMs` 表示耗时。清理前已结束的流保存在 `previousStreams`，跨清理或重新打开的流保存在 `streams`。
- `held-at-stop` 表示采集截止时仍观测到占用。`unknown` 表示证据不足。审查时核对 `observedMs`、重开记录以及页面恢复、重载或身份切换时刻。时间先后不能单独证明释放由删除触发。此项不改变用例评分。

## Vite 会话引用定位（单独运行）

用于定位切工作区后首发卡在本地模型准备阶段的问题。采集是可选的，独立于评分器，不会自动运行、清理登记、刷新页面、放行审批或重发题目。

## 运行

先启动已登录的本机 prod 开发窗口，使用 Vite 渲染端，停在一个空闲 QA 工作区。确认端口只对应一个 Electron 主进程。以下命令在自测项目根目录执行，示例 PID 和工作区 ID 需换成本次的值。首次调用使用新的输出目录。

```sh
node scripts/workspace-sse.mjs --config config.coverage-100.json --pid 3672 --output runs/mw12-observe --seconds 600
```

看到 `READY` 后在另一个终端运行用例。要还原四个历史工作区，先在同一个窗口依次打开三个不同 QA 工作区中已完成的会话，确认已加载、未处于执行或审批状态。随后连续跑两题。若只做对照，在新启动的窗口仅指定 INT-05。

```sh
node src/main.mjs --config config.coverage-100.json --keep-workspaces --case INT-04 --case INT-05
```

等待上一题空闲后至少 60 秒，保留现场。若需验证回收，等用例结算并确认没有草稿、附件、待办或运行任务后，正常切换到其他已完成的 QA 会话，记录人为切换时间。此操作会改变状态，不能把此后恢复当作客户端自动恢复。观察窗口到期自动结束，也可以在输出目录新建空文件 `stop-tracing` 结束。等待 `END`，用本轮 INT-05 的 `result.json` 中的 `workspaceId` 做关联。

```sh
node scripts/analyze-workspace-sse.mjs runs/mw12-observe ws_387b6d9da985
```

## 如何读证据

- `reference-events.ndjson` 记录非暂停日志断点命中的事件、毫秒时间和调用文件。track 的 value 为操作前的引用数，notification-delay 与 retain 的 value 为毫秒。行号对应运行时 Vite 转换代码。仅出现通知定时器不足以证明引用归属，还要匹配相同工作区、相同会话的调用栈、增减记录与快照余额。
- `workspace-refs.ndjson` 约每 500 ms 读取已加载的同步注册表，包含工作区引用、跟踪计数、空闲定时器、审批和追问状态及当前回收资格。计时器存活与网络连接占用须分别核对。
- `budget.policy` 区分旧版空闲保留上限（`idle-retained`）与新版同源软预算（`per-origin-soft`）。`budget.groups` 按服务来源分别统计候选、受保护项和挂起项。运行中或正在恢复的会话可使连接数超过软预算。服务来源使用当前快照内的代号。
- 对照 `evict-check`、`budget-suspend`、`transport-start` 与 `recovering`、`transportSuspendedForBudget`、`transportDisposed`。传输挂起时业务引用可以继续存活。确认具体连接占槽或归还仍需 NetLog 证据。
- `network-timeline.ndjson` 保存脱敏 CDP 请求时序。`socket-phases.ndjson` 是连续 NetLog 导出的结构化事件，保留同源请求、连接池等待、绑定和归还，不保存完整 URL、请求头、正文或原始 NetLog。
- `analysis-<工作区>.json` 按目标 SSE 收到 HTTP/1.1 200 至下一同源响应头给出时间窗，按间隔降序排列。核对 first 和 last 的采样时间、连接 ID、绑定区间及 registry.reason。只有观察到 SOCKET_IN_USE 结束的绑定才算 confirmed。modelReadiness 区分未取得连接即取消与成功取得连接的请求，sendToEndMs 含网络传输。
- `capture.json` 中的 trace.loss、errors、invalidated、timeline.dropped 等标记缺测。采集开始前就存在的连接可能缺少绑定，结束时仍在用的连接可能缺少归还。对照组需同时查看同步注册表。无法归属时保留未知。

仅支持能取得当前 Vite 模块的开发窗口，要求 PID、用户目录及所选 QA 匹配。观察期间不要与其他 Chromium Tracing 会话并用。采集使用独立 CDP 连接、非暂停断点与控制台调试事件，可能引入额外开销，适用于归因。模块变更或刷新后需要重新挂载。若遇到加载错误，应检查窗口状态、保存日志，避免在未确认上一题状态时继续切换。
