# Linux 自测包使用说明

本包包含自测脚本和配套数据集。客户端、客户端依赖、Linux 系统服务需单独准备。请将旧包和历史 runs 留在原处备查，将新包解压到空目录。目录示例如下。

```text
/home/huawei/Desktop/mw/
  client/
  mobilework-eval-linux-bundle/
    mobilework-dev-eval/
    test_data/
```

发行包内三份配置的 `clientRoot` 均为 `/home/huawei/Desktop/mw/client`。仓库中的相对路径供本地开发使用，打包时才写入 Linux 路径。请保留目标客户端的现有版本，记录其提交号后再做复验。

## 检查环境与启动

请使用图形桌面中的普通用户，在终端执行以下命令。建议 Node 24，至少 22.15，另需 pnpm、Bun、Python 3、ss 和 ps。客户端项目须在 Linux 上装好依赖。

```bash
cd /home/huawei/Desktop/mw/mobilework-eval-linux-bundle/mobilework-dev-eval
bash scripts/setup-linux.sh --check-only
node scripts/check-linux-sandbox.mjs
MOBILEWORK_ENV=prod node src/start-dev.mjs --config config.coverage-100.json
```

默认以 prod 环境启动可测试的开发窗口，CDP 端口为 9223。需要显式指定时可在启动命令前设置 `MOBILEWORK_ENV=prod`。显式设置的 uat 环境仍会生效。无需设置禁用 Electron 沙箱的环境变量。

公众版 prod 预检会查询 `MobileWorkSandbox.service`，确认服务 active 和 `127.0.0.1:34261` 可连接。没有安装时会按当前 CPU 架构显示准备和安装说明。请先让管理员核对软件来源和系统影响，脚本不会自动执行安装或提权。服务未运行、systemd 不可访问、端口不通分别给出诊断。服务端口能连接只代表传输层可达，实际 gRPC 握手由 Coder 启动时完成。

## 探活与执行

保持启动终端打开，在开发窗口登录。另开终端，进入同一自测脚本目录。

```bash
cd /home/huawei/Desktop/mw/mobilework-eval-linux-bundle/mobilework-dev-eval
node src/main.mjs --config config.coverage-100.json --probe &&
  node src/main.mjs --config config.coverage-100.json --plan
```

探活和桌面实跑会核验监听进程、启动标识及用户目录。配置的 `electronUserData` 只用于与实测路径比对，无法从运行进程确认目录时停止。每次探活与启动都会检查工作空间总数，超过 10 个会直接预警。启动清理只会取消归属当前 `runs/` 目录的已核实历史 QA 登记，选择 N 可保留；如需一次性清理旧包残留的历史 QA 登记（不删磁盘文件），可运行 `node scripts/clean-qa-workspaces.mjs --config config.coverage-100.json`。若还需关闭周期清理，可用 `npm run coverage100 -- --keep-workspaces`。

Linux 包的 100 题配置会为 OPS-C17、WB-WEB-01 和 WB-WEB-02 自动提供网页素材。计划阶段只检查四个 HTML 文件，实跑时在 127.0.0.1:18080 启动临时服务，缺失页返回 404，批次结束后关闭。使用已有服务时可先设置 `export MW_EVAL_WEB_BASE_URL=http://127.0.0.1:18080`，并自行确认四个页面及缺失页可从客户端访问。

实际测试会创建 QA 工作区并请求模型。请使用独立测试账号和空白工作台，避免在运行中手动切页或重发。MOD-07、BND-OPS-02、MEM-01 和 MEM-03 需要客户端模型代理。Linux 无法验证 Windows 原生另存为对话框。计划成功不代表全部业务通过。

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
- 多个 PID 仅在共享同一监听套接字且能核验 Electron 进程树时合并。用 `ss -H -ltnpe 'sport = :9223'` 查看监听信息。需要当前用户可读取对应的 /proc 进程信息。

## 维护者重新打包

在自测项目的 Git 仓库根目录运行 `python scripts/build-linux-bundle.py ../上一版.tar.gz`，同目录需有旧包的 `.sha256`。脚本从校验通过的旧包提取数据集，从当前提交提取工具，按 Linux 路径生成三份配置。若需打入未提交的修复，用 `--overlay` 逐一列出文件，包内 `BUILD.json` 会记录清单。
