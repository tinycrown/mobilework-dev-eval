# Linux 自测包使用说明

本包包含自测脚本和配套数据集。客户端、客户端依赖、Linux 系统服务需单独准备。请将旧包和历史 runs 留在原处备查，将新包解压到空目录。目录示例如下。

```text
/home/huawei/Desktop/mw/
  MW-V1.0.1/
  mobilework-eval-linux-bundle/
    mobilework-dev-eval/
    test_data/
```

包内三份配置均从配置文件所在目录查找 `../../MW-V1.0.1`。换目录时可在启动和测试命令中同时指定 `--client-root /实际路径/MW-V1.0.1`。

## 检查环境与启动

请使用图形桌面中的普通用户，在终端执行以下命令。建议 Node 24，至少 22.15，另需 pnpm、Bun、Python 3、ss 和 ps。客户端项目须在 Linux 上装好依赖。

```bash
cd /home/huawei/Desktop/mw/mobilework-eval-linux-bundle/mobilework-dev-eval
bash scripts/setup-linux.sh --check-only
node scripts/check-linux-sandbox.mjs
node src/start-dev.mjs --config config.coverage-100.json
```

默认以 prod 环境启动可测试的开发窗口，CDP 端口为 9223。需要显式指定时可在启动命令前设置 `MOBILEWORK_ENV=prod`。显式设置的 uat 环境仍会生效。无需设置禁用 Electron 沙箱的环境变量。

公众版 prod 预检会查询 `MobileWorkSandbox.service`，确认服务 active 和 `127.0.0.1:34261` 可连接。没有安装时会按当前 CPU 架构显示准备和安装说明。请先让管理员核对软件来源和系统影响，脚本不会自动执行安装或提权。服务未运行、systemd 不可访问、端口不通分别给出诊断。服务端口能连接只代表传输层可达，实际 gRPC 握手由 Coder 启动时完成。

## 探活与执行

保持启动终端打开，在开发窗口登录。另开终端，进入同一自测脚本目录。

```bash
node src/main.mjs --config config.coverage-100.json --probe
node src/main.mjs --config config.coverage-100.json --plan
```

确认探活和计划后选择需要的命令。实际测试会创建 QA 工作区并请求模型。请使用独立测试账号和空白工作台，避免在运行中手动切页或重发。100 题配置保留原有记忆专项、审批辅助及追问首项设置。Linux 无法验证 Windows 原生另存为对话框，该项仍会如实标记。

```bash
# 单题
node src/main.mjs --config config.coverage-100.json --case SES-02
# 联合 22 题，排除个人记忆 MEM-01 与 MEM-03
npm run joint
# 全部 100 题
npm run coverage100
```

## 排查连接失败

- 普通用例只请求刷新工作区列表。100 题最后三项依次为 WS-ABA-LIVE、SES-RELOAD-LIVE 和 SES-SSE-LIVE。后两项会重载页面，可用 `--case` 单独复测。
- 重载后核对新文档、原会话与工作区、连接和令牌状态、工作区租约、模型目录。检查失败时看用例 result.json 的 `reload_readiness` 和 `renderer_workspace`。不会因为后端 HTTP 200 就认定 UI 已恢复。
- 连续两次相同桌面就绪故障后，后续桌面题记为取消、未启动。独立专项仍可运行，显式配置的全批错误上限仍优先。先检查 run.json 的 `desktopCircuit`，恢复连接后再复测。
- 日志保存在 runs 的批次目录。采到可识别的连接诊断时生成 client-diagnostics.ndjson。只从已核实的客户端目录读取本批日志增量，每个文件至多 4 MiB。CDP 和日志可能观测到同一事件。
- 端口存在多个监听 PID 时，只在确认同属一个 Electron 主进程且可执行文件一致的情况下合并。若仍报冲突，可用 `ss -H -ltnp 'sport = :9223'` 核对，避免同时启动多个客户端。
