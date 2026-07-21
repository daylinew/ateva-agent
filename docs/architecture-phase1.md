# ATEVA Agent 当前架构（Pi 0.80.10）

## 1. 目标

当前版本建立一个可运行、可测试、支持长任务恢复并可继续产品化的企业编码 Agent：

- 对外只呈现 ATEVA Agent 品牌、命令、目录与事件协议；
- 基于 Pi 0.80.10 二次开发：交互会话复用 `AgentSessionRuntime`、`InteractiveMode` 和 `pi-tui`，非交互任务使用独立 `AgentHarness`；
- 以薄 fork 维护品牌替换与产品功能裁剪，避免把企业业务逻辑写入 Pi 交互内核；
- 通过 ATEVA Inline Extension 注入 Agent Profile、Subagent 和 Workflow；
- 优先服务 Windows 上的 MCU/RTOS C/C++ 与 AUTOSAR Classic 项目；
- 让后续 VS Code、WebUI、GitLab 和企业策略层复用同一 ATEVA 运行时。

当前迭代明确不实现 VS Code 扩展和 WebUI；也不实现网络域名白名单或 CPU/磁盘配额。GitLab 自动提 MR、组织级 RBAC、模型代理网关和 RAG 仍不在当前范围。

## 2. 分层

```text
┌────────────────────────────────────────────────────────────────────┐
│ ATEVA Agent CLI                                                    │
│ chat / run / agent / workflow / task / update / config / doctor │
├────────────────────────────────────────────────────────────────────┤
│ Pi InteractiveMode / pi-tui（原生终端交互）                       │
│ editor │ markdown │ tool/diff cards │ model selector │ sessions   │
├────────────────────────────────────────────────────────────────────┤
│ ATEVA Inline Extension                                             │
│ /agent │ /workflow │ /workflow-history │ subagent tool           │
├────────────────────────────────────────────────────────────────────┤
│ ATEVA 产品编排                                                     │
│ AgentRegistry │ SubagentOrchestrator │ AtevaWorkflowEngine        │
├────────────────────────────────────────────────────────────────────┤
│ ATEVA Runtime Adapter                                              │
│ 品牌系统提示 │ 受控规则 │ 模型路由 │ 路径边界 │ ATEVA 事件       │
├────────────────────────────────────────────────────────────────────┤
│ Pi 0.80.10 interactive + noninteractive kernels                   │
│ provider/model │ AgentSession │ AgentHarness │ tools                 │
├────────────────────────────────────────────────────────────────────┤
│ 本地工作区、工具链与企业批准的公网或本地 LLM API                 │
└────────────────────────────────────────────────────────────────────┘
```

已有全景图见 [`docs/architecture/ateva-agent-architecture.png`](architecture/ateva-agent-architecture.png)，可编辑源文件为 [`ateva-agent-architecture.drawio`](architecture/ateva-agent-architecture.drawio)。

## 3. 组件职责

### Pi 原生 CLI/TUI

`src/cli/pi-interactive.ts` 以 ATEVA 自有路径创建 Pi `AuthStorage`、`ModelRegistry`、`SettingsManager` 和 `SessionManager`，再通过 `createAgentSessionRuntime` 启动 `InteractiveMode`。交互层直接使用 `pi-tui`，所以多行编辑、Markdown、流式输出、工具调用卡片、Diff、模型选择器、会话树、恢复/分支和快捷键均沿用 Pi 的行为。

`src/cli/app.ts` 保留 ATEVA 顶层命令解析。真实 TTY 中，无参数调用先进入 ATEVA 会话中心，`chat` 直接进入 Pi TUI；`run`、`agent run`、`session`、`workflow`、`task`、`update`、`config`、`model` 与 `doctor` 仍提供脚本化入口和 ATEVA JSON/JSONL 输出。会话中心通过 Inline Extension 的自定义 `pi-tui` 组件接入，不侵入 Pi 的 Agent loop。

### ATEVA 薄 fork

`vendor/pi-coding-agent` 固定在 Pi 0.80.10 基线上。fork 的维护边界只有：

- ATEVA Agent 品牌、包运行目录与可见提示；
- 面向企业产品的命令和参数裁剪；
- `models.json` 严格模型白名单，不暴露未获企业声明的 Pi 内置模型。

TUI 主题、导出模板等 Pi 资源由 ATEVA 构建脚本复制到发行包，这是打包步骤，不向 fork 增加产品业务逻辑。

Agent Profile、Subagent、Workflow、项目规则、汽车领域提示词和企业策略不进入 fork，而由 ATEVA Runtime 与 Inline Extension 实现。这样升级 Pi 时只需重放小范围补丁，并能继续继承上游 TUI 改进。底层包名仍会出现在源码、锁文件、SBOM 和第三方声明中，这是合规与可维护性的需要，不属于用户界面品牌泄漏。

### ATEVA Inline Extension 与 Agent Registry

`src/cli/pi-extension.ts` 使用 Pi Inline Extension API 注册：

- `subagent` 工具；
- `/agent`、`/agents` Profile 选择命令；
- `/workflow`、`/workflows` Workflow 选择与执行命令；
- `/workflow-history` Workflow 历史列表、步骤图和安全续跑；
- 模型和 thinking level 变更事件，用于同步 ATEVA 默认配置；
- ATEVA 窗口标题、状态栏和 Workflow 结果消息。

`src/agents` 定义七个内置 Profile，并可加载 ATEVA YAML/JSON Profile。Profile 决定独立系统提示词、工具白名单、可选固定模型、thinking level、超时和受控项目规则；结构化输出契约由具体 Subagent 任务包声明。

切换 Profile 会启动新会话，使新 Profile 的系统提示词和工具边界完整生效。项目级 Profile 默认关闭；只有 `allowProjectAgents: true` 时才加载 `.ateva-agent/agents`。

### Runtime Adapter

`src/runtime` 把 ATEVA Profile 映射为交互 `AgentSession` 或非交互 `AgentHarness`：

- 所有数据路径显式指向 ATEVA Agent Home，不使用 Pi 上游默认目录；
- 自动加载工作区范围内的 `AGENTS.md`，自动发现用户级/项目级 Skill；
- 禁用 `CLAUDE.md`、外部 extension、prompt template 和 theme，只加载受信任的 ATEVA Inline Extension；
- 允许 Profile 通过 `contextPolicy.projectRules` 追加位于 `contextRoot` 内的规则文件；
- 只激活 Profile 声明且运行时实际存在的工具；
- 把底层消息和工具事件转换为 `ateva.session.*`、`ateva.message.*`、`ateva.tool.*`；
- 系统提示始终声明 ATEVA Agent 产品身份；
- 强制关闭 Pi 安装遥测与分析设置。

ATEVA fork 在 Pi `ModelRegistry` 边界实施严格模型白名单：仅保留 `models.json` 的 `providers.*.models[]` 或 `providers.*.modelOverrides` 明确声明的模型。Provider 级 `baseUrl`、`apiKey`、`headers`、`compat` 和环境变量只提供连接或凭据配置，不能单独让模型进入目录。该约束同时覆盖模型选择器、初始模型解析、脚本命令和 Runtime，避免任一路径回退或合成未批准模型。

Pi 原生 `/model` 每次打开都会调用 `ModelRegistry.refresh()`，因此在会话内重新读取 `models.json`。模型切换先由 Pi 保存到交互设置，再由 ATEVA `model_select` 事件处理器写入 `config.json`，成为后续会话默认模型。文件缺失或白名单为空时，模型目录保持为空并返回无可用模型提示；Schema/解析错误时目录同样为空，并通过启动诊断和选择器显示具体错误。两类情况都不降级到 Pi 内置目录，修正文件后重新打开 `/model` 即可热恢复。若持久化默认值已不在白名单中，启动模型解析会改用实际可用模型，ATEVA 同步逻辑再修复 `config.json` 和继承型 Subagent 的路由。

### 非交互 Harness 与长任务监督

`src/harness` 直接使用 `@earendil-works/pi-agent-core` 的 `AgentHarness`。CLI `run`、Subagent 和 Workflow Agent 步骤不依赖 Pi 交互层的 `AgentSession` loop。每次执行都由 ATEVA supervisor 管理：

- `execution-runs.sqlite` 记录 run、心跳、事件和 durable session checkpoint；
- watchdog、最大总时长与父级取消共同终止失联任务；
- turn、tool call、重复调用和无进展预算阻止无界循环；
- 进程重启后把过期 lease 标为 `interrupted`，由 `task resume` 在显式确认副作用后重新打开原 JSONL 会话；
- 默认任务上限 24 小时，适合十几个小时的受监督执行。

交互 TUI 仍刻意保留 Pi 原生 `AgentSessionRuntime`；这是两条内核路径共享模型、工具和会话格式，不是把长任务监督塞入交互 UI。

### Subagent

`src/subagents` 提供独立于模型实现的 `SubagentInvoker` 接口和三种编排：

- `single`：单角色、单任务；
- `parallel`：多个独立任务，稳定保持输入结果顺序；
- `chain`：串行传递 `{previous}`，失败即停。

每个子任务建立独立的非持久 AgentHarness 会话，不继承父会话历史。子 Agent 最终上下文由以下部分组成：

```text
子 Agent 独立系统提示词
+ 自动发现的 AGENTS.md
+ 自动发现的 Skill 清单
+ 项目共享规则的受控子集
+ 主 Agent 下发的结构化任务包
+ Agent 通过获准文件工具按需读取的代码知识
+ text / JSON 结构化输出契约
```

本阶段没有 RAG、向量索引或外部知识库。“按需知识”是子 Agent 根据任务包中的路径、符号和 `contextRefs` 线索，使用已授权仓库工具读取必要文件。

Profile 可指定自己的 `provider/model` 和系统提示词；未固定模型的子 Agent 继承主会话当前模型。工作目录会规范化并校验在父工作区内，并行队列有任务数和并发数上限，所有模式支持超时与取消。子会话不注入 `subagent` 工具，因此不会递归扩散。

每个任务可指定 `text` 或受限 JSON 输出契约。JSON 结果必须是完整单一对象，并校验必填字段、额外字段和七种顶层字段类型；这只约束接口结构，不证明内容真实或合规。

### Workflow

`src/workflow` 是与模型解耦的确定性执行器，负责：

- 加载和校验 `ateva-agent/v1` 定义；
- 解析输入与 `{{inputs.*}}`、`{{steps.*.output}}` 模板；
- 执行 single/sequence/parallel 节点；
- 控制全局/局部并发、超时、重试、取消与失败策略；
- 持久化运行、步骤 checkpoint、结果和有序事件流；
- 支持显式副作用确认的安全续跑；
- 通过 `AgentExecutor` 接口调用 ATEVA Runtime。

Workflow 步骤使用独立 AgentHarness 会话。执行顺序由 YAML/JSON 决定，模型不负责自行跳过编排节点。运行快照写入 `workflow-runs.sqlite`；CLI 可查询或续跑，TUI 的 `/workflow-history` 可浏览步骤图并确认恢复。

## 4. 数据流与边界

一次交互任务的数据流：

1. ATEVA CLI 从 ATEVA Agent Home 读取配置，加载允许的 Agent Profile，并创建 Pi runtime services。
2. Pi `InteractiveMode` 负责终端输入、渲染、会话操作与模型选择；ATEVA Inline Extension 提供企业命令和 `subagent` 工具。
3. Runtime 根据入口创建交互 AgentSession，或创建受 supervisor 管理的非交互 AgentHarness。
4. 系统提示、显式允许的项目规则、用户任务或 Subagent 任务包、当前会话历史，以及 Agent 通过工具选取的必要文件/命令输出进入模型上下文；Subagent 不继承父会话历史。
5. 模型返回文本或工具调用；工具先经过分段 Allow/Ask/Deny 策略。宿主模式按当前用户权限运行，配置 Docker/Podman 时 Shell 子进程进入一次性容器；交互入口由 Pi TUI 显示过程。
6. 若启用会话持久化，会话数据写入 ATEVA Agent `sessions` 目录；模型和 thinking 选择同步为后续会话默认值。

边界要点：

- “本地 Agent”指编排、文件访问和工具执行在本地，不代表模型推理必然在本地；
- 选择公网模型时，发送给模型的上下文会离开企业终端；
- ATEVA Agent 不主动上传整个仓库，但 Agent 可按任务读取多个文件，实际出站内容取决于 Prompt、工具执行和会话上下文；
- Provider 的日志、保留和训练策略不受本地 `telemetry: false` 控制；
- 当前版本不提供 RAG、向量索引或外部知识库，`contextRefs` 只是任务中的定位线索。

## 5. 存储

运行时通过 `ATEVA_AGENT_HOME` 解析所有产品数据。Windows 默认根目录为 `%LOCALAPPDATA%\ATEVA Agent`，非 Windows 为 `$XDG_CONFIG_HOME/ateva-agent` 或 `~/.config/ateva-agent`。

```text
ATEVA Agent Home/
├─ config.json             # ATEVA 默认配置
├─ credentials.json        # Pi AuthStorage 的 ATEVA 路径
├─ models.json             # provider/model 严格白名单
├─ runtime/                # TUI settings、keybindings 与运行资源
├─ sessions/               # Pi JSONL 会话转录
├─ sessions.sqlite         # 可重建的跨项目会话目录与归档元数据
├─ execution-runs.sqlite   # Harness lease、心跳、事件与 checkpoint
├─ workflow-runs.sqlite    # Workflow 快照、步骤结果与事件流
├─ workspace/              # --global 无项目会话的托管工作目录
├─ agents/
├─ workflows/
├─ artifacts/
└─ logs/
```

`SessionService` 从 Pi JSONL 重建 SQLite 目录，并在交互 turn 完成或持久化 Runtime prompt 完成后更新索引。归档只写 `archived_at`，不会移动转录；删除只允许发生在受管 `sessions/` 路径内。项目 ID 由最近 Git 根目录的规范化路径派生，无项目会话显式指向 `workspace/`。

`artifacts/tool-output/<date>` 保存实际被上下文压缩的 Shell 工具结果快照；写入失败时压缩器 fail-open。Workflow 与 Harness 的结构化审计状态分别持久化在两个 SQLite 数据库中；会话正文仍使用 JSONL。

## 6. 安全模型

工具调用先经过用户级策略。Shell 命令在执行前按引号感知方式拆分 `;`、`&&`、`||`、pipeline、后台运算符、换行和 `$()`，对每个 segment 独立计算 Allow/Ask/Deny。它不是完整 Shell 解释器，也不能推断程序参数执行后的真实语义。

可选 Docker/Podman adapter 为 Shell 子进程提供只读根、cap-drop、`no-new-privileges`、临时 `/tmp` 和仅工作区读写挂载；ATEVA 主进程以及 read/edit/write 等文件工具仍在宿主运行，因此这不是覆盖整个 Agent 的强隔离。产品明确不实现网络域名白名单或 CPU/磁盘配额，这些控制由外部容器、OS、CI 或远程执行环境承担。详细控制清单见[安全指南](security.md)。

## 7. 扩展方向

后续前端应依赖 ATEVA Agent 自有协议和公开 TypeScript API，不直接耦合 vendored Pi fork：

- VS Code 消费 `ateva.*` 事件、Diff 和审批 API；
- WebUI 消费 Workflow run/step 状态和审计记录；
- GitLab Adapter 把 Issue/MR/CI 上下文转换为受控任务输入；
- 远程执行 Adapter 可在现有本地 Docker/Podman Shell adapter 之外接入企业执行平台；
- Model Gateway 完成脱敏、DLP、配额、审计与供应商路由。
