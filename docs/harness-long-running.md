# ATEVA Harness 与长任务

非交互 `run`、Subagent 和 Workflow Agent 步骤使用独立的 Pi 0.80.10 `AgentHarness`，不再经由交互层的 `AgentSession` 循环。交互 `chat` 仍保留 Pi 原生 `AgentSessionRuntime` 和 `pi-tui`。

## 运行保护

每个 Harness 任务都写入 `execution-runs.sqlite`：

- 15 秒默认心跳和进程 lease；
- 无事件 watchdog；
- 最大总时长；
- turn、tool call、连续相同 tool call、无进展 turn 四类预算；
- tool/message/save-point 事件日志；
- durable session ID/path 检查点；
- SQLite WAL 与 5 秒 busy timeout。

默认最大任务时长为 24 小时，Workflow 默认单步骤 24 小时、整体 48 小时。所有限制可在 `config.json` 中调整：

```json
{
  "harnessMaxTurns": 256,
  "harnessMaxToolCalls": 2048,
  "harnessMaxRepeatedToolCalls": 12,
  "harnessMaxNoProgressTurns": 8,
  "harnessHeartbeatIntervalMs": 15000,
  "harnessWatchdogTimeoutMs": 600000,
  "harnessMaxDurationMs": 86400000
}
```

这些预算不限制 CPU 或磁盘。ATEVA Agent 也没有域名白名单；这两类控制按产品决定保持在外部运行环境。

## 重启恢复

新进程会把超过两倍 watchdog 时间、仍标记为 running 的 lease 改为 interrupted。它不会自动重放命令。

```powershell
ateva-agent task list
ateva-agent task show <run-id>
ateva-agent task resume <run-id> --confirm-side-effects
```

`task resume` 会打开原 AgentHarness JSONL 会话，并要求 Agent 先重新检查外部状态。由于最后一个 save point 之后仍可能已经发生副作用，必须显式传入确认参数。

Workflow 使用更细的步骤检查点：

```powershell
ateva-agent workflow resume <run-id> --confirm-side-effects
```

成功步骤直接复用；失败、取消或未完成步骤重新执行。原生 TUI 的 `/workflow-history` 提供运行列表、步骤图和同样的确认恢复流程。

## Shell 策略与容器

Shell 策略在执行前解析 `;`、`&&`、`||`、pipeline、换行、后台运算符和 `$()` 子命令，并对每个 segment 独立执行 Allow/Ask/Deny。任一 segment 为 Deny 时整条命令拒绝；否则 Ask 优先于 Allow。

可选 Docker/Podman shell sandbox：

```powershell
ateva-agent config set sandboxMode docker
ateva-agent config set sandboxImage node:22-bookworm-slim
ateva-agent doctor
```

容器使用只读根文件系统、drop all capabilities、`no-new-privileges` 和临时 `/tmp`；只有 workspace 以读写方式挂载。文件读取/编辑工具仍在宿主工作区工作，shell 子进程进入容器。`sandboxMode=host` 是默认值。

## 安装、更新和稳定性验证

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
ateva-agent update check
ateva-agent update install --yes
npm run test:tty
npm run test:soak -- --hours 12 --model provider/model --model provider2/model
```

更新检查只读；安装必须显式 `--yes`。`test:tty` 必须从真实交互终端运行。Soak runner 记录每轮 provider/model、耗时、退出码、超时和进程 RSS 到 JSONL；需要调用者提供模型凭据。
