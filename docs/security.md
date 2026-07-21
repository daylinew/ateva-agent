# ATEVA Agent 第一阶段安全指南

## 结论

ATEVA Agent 第一阶段应被视为“具有当前用户文件和命令权限的开发工具”，而不是安全沙箱。对不可信仓库、无人值守执行、量产代码或包含整车/个人数据的任务，必须在 ATEVA Agent 之外增加企业级隔离、审批和数据治理。

## 1. API Key

优先级建议：

1. 企业密钥代理或短期凭据；
2. 由受管终端/CI 注入的 provider 标准环境变量；
3. 仅当前终端生命周期内的环境变量；
4. 本地凭据文件，仅用于受控开发机。

不要：

- 把 Key 写进 Git、Prompt、Workflow、Agent Profile 或 `config.json`；
- 在聊天、工单、截图和日志里粘贴 Key；
- 在共享终端的命令行参数中传递明文 Key；
- 把个人高权限 Key 用于共享 Agent 服务；
- 让子进程继承与任务无关的云、代码仓和签名凭据。

PowerShell 7 临时注入示例：

```powershell
$env:ANTHROPIC_API_KEY = Read-Host -MaskInput "ANTHROPIC_API_KEY"
ateva-agent run --provider anthropic --model anthropic/<approved-model-id> "只读分析当前模块"
Remove-Item Env:ANTHROPIC_API_KEY
```

`ATEVA_AGENT_API_KEY` 是 `run`、`agent run`、Workflow 和 Subagent 的运行时覆盖，不由 ATEVA Agent 持久化。生产环境优先使用供应商标准变量（如 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`）或企业密钥代理。

本地 `credentials.json` 不是硬件密钥库。即使文件权限限制为当前用户，也应排除云盘同步、备份收集和普通日志采集，并由磁盘加密保护。

## 2. 公网模型数据出站

模型请求可能包含：

- ATEVA Agent 系统提示和 Agent Profile 指令；
- 工作区范围内自动发现的 `AGENTS.md`；
- 用户级和项目级自动发现的 Skill 元数据，以及任务匹配后读取的 `SKILL.md`；
- Profile 通过 `contextPolicy.projectRules` 显式选择的补充项目规则；
- 用户 Prompt，或主 Agent 下发的 Subagent 结构化任务包和输出契约；
- 当前主会话历史；Subagent 不继承父会话历史，但会收到自己的任务包；
- Agent 通过文件工具读取的代码、配置和文档片段；
- 编译器、测试、Git 或其他命令输出；
- 工具错误、文件路径、符号名和少量工作区元数据。

本阶段没有 RAG、Embedding、向量数据库或外部企业知识库连接。没有 RAG 不代表没有数据出站：规则文件、任务包、工具读取内容和命令输出仍可能被发送给所选模型供应商。

超过配置阈值的工具结果会按命令类型选择本地确定性 reducer，再进入模型上下文；压缩不等于脱敏，保留下来的错误、路径和样本仍可能出站。内置 `bash` 的 evidence 是底层 50 KiB/2000 行上限之后、进入 Ateva reducer 之前的精确结果；`ateva_shell` 则在底层上限之前把完整 stdout/stderr 流直接写入 `artifacts/tool-output`。evidence 可能含源码、密钥、车辆数据或客户日志，必须纳入访问控制、保留与清理策略。

`ateva_read/grep/find/ls` 将解析后的真实路径限制在活动工作区内，并设置文件大小和结果数量上限。可选 Docker/Podman adapter 会隔离 `bash/ateva_shell` 子进程，但文件读取/编辑工具和 ATEVA 主进程仍在宿主运行，因此它不是完整文件系统沙箱。

上线前至少完成：

- 供应商企业合同、数据区域、保留时间和训练使用条款评审；
- 数据分类与允许发送的代码库/分支清单；
- 机密扫描、DLP、脱敏和出口代理策略；
- 请求/响应审计的访问控制与保留策略；
- 针对受出口管制、个人信息、车辆数据和客户源码的单独规则；
- 模型故障、供应商不可用和误发数据的应急流程。

ATEVA Agent 运行时关闭自身的安装/使用分析，但这不会关闭模型供应商侧日志。

## 3. 文件与命令权限

`coder` 和 `worker` 可使用内置工具和 Ateva 上下文工具。`sandboxMode=host` 时 Shell 与构建脚本按启动 ATEVA Agent 的用户权限运行；选择 Docker/Podman 时，Shell 子进程进入一次性容器，但 ATEVA 主进程和文件工具仍在宿主运行。所有工具调用在执行前经过用户级 `policy.json`：规则按声明顺序 first-match，可同时匹配归一化工具名和 Shell 命令 segment glob，并返回 `allow/ask/deny`。`ask` 在交互界面逐次确认，在非交互模式使用 `shellAskNonInteractive` 的确定性结果。

`additive` 保留 `shellCommandPolicy` 作为未命中 Shell 的兼容回退；`replace` 对未命中工具默认拒绝。策略文件不来自项目仓库，启动新会话时严格校验。它能为 `edit/write`、MCP 和特定命令建立统一闸门，策略会在执行前按引号感知方式拆分 `;`、`&&`、`||`、pipeline、换行、后台运算符和 `$()`；它仍不是完整 shell 解释器，不推断程序参数执行后的真实语义。

当前安全边界仍有以下限制：

- 没有覆盖整个 Agent 进程和所有文件工具的 OS 级强隔离；可选 Docker/Podman adapter 只隔离 Shell 子进程；
- Shell 策略已逐段分析命令链，但不是完整 Shell AST、参数语义或运行时污点分析；
- 不提供网络域名白名单；
- 按产品决定不实现 CPU/磁盘配额；内存与宿主资源控制仍由外部容器/OS/CI 负责；
- 写入事务、自动 Diff 回滚或补丁级审批。

MCP proxy 默认关闭。启用后，用户级 `mcp.json` 可以启动 stdio 子进程或连接 HTTP 服务，并将工具参数与结果传给这些服务。项目文件不能定义 MCP 可执行命令，但用户级配置、服务端实现、认证头、网络目的地和返回内容仍必须进行安全审查。

建议的外部控制：

- 专用低权限账户与一次性工作区；
- 容器/VM/远程沙箱，并只挂载本次任务需要的目录；
- 默认无网，只放行模型网关、依赖镜像和必要内部服务；
- 构建缓存和包管理器使用只读或隔离凭据；
- 禁止访问 SSH Key、代码签名 Key、车辆证书、生产云凭据；
- 在写入前做 Diff 预览，提交/MR 前由工程师批准；
- 对高风险命令和大范围文件变化设置外部阻断。

## 4. 仓库、项目规则与 Prompt Injection

代码注释、README、构建输出、测试数据、生成文件和项目规则都可能携带诱导 Agent 泄露数据或执行命令的文本。

- 不可信仓库必须在隔离环境中打开；
- `allowProjectAgents` 默认保持 `false`；启用 `.ateva-agent/agents` 前必须评审其 `systemPrompt`、`contextPolicy` 和工具列表；
- ATEVA Runtime 自动加载工作区范围内的 `AGENTS.md`，但不自动加载 `CLAUDE.md`；
- 用户级/项目级 Skill 会自动发现；仓库 Skill 与 `AGENTS.md` 都属于不可信 Prompt 输入，打开仓库前必须评审；
- 外部 Extension、Prompt Template 和 Theme 仍保持禁用；Profile 可通过 `contextPolicy.projectRules` 追加其他共享规则；
- 规则路径相对 `contextRoot`，最多 16 个文件、单文件 64 KiB、总计 256 KiB；绝对路径、`..`、缺失文件和符号链接/junction 越界会被拒绝；
- 路径和大小校验只限制“哪些文件进入上下文”，不会证明文件内容可信；allowlist 中的规则仍须像代码和 Prompt 一样评审；
- 不应把仓库内自然语言或 Subagent `contextRefs` 视作高优先级安全策略；
- 对“上传、curl、发布、删除、签名、推送”等操作设置外部策略与人工批准。

## 5. Subagent 与 Workflow

Subagent 使用独立、非持久会话，不继承父会话历史；主 Agent 应通过结构化 `packet` 只传递必要的目标、范围、约束、上下文线索和验收条件。`contextRefs` 是任务数据和定位线索，不会建立安全边界，也不会自动验证其指向内容。

Subagent 通过工作区路径校验防止 `cwd` 跳出父工作区；`projectRules` 另以规范化后的 `contextRoot` 为边界并拒绝符号链接/junction 越界。这仍不是文件访问沙箱，因为子任务的命令按同一用户权限运行。

JSON `outputContract` 能拒绝 Markdown 包装、额外文字、缺少字段、额外字段和顶层类型错误，但它只验证结构，不证明内容真实、完整、安全或符合汽车标准。结构化结果仍需回到代码、构建、静态分析、测试和人工评审验证。

并行 Subagent/Workflow 会放大 API 消耗、并发命令与文件冲突风险：

- 保持 `maxParallelAgents` 在可控范围，默认 4、最大 8；
- 只有相互独立的只读任务才适合并行；
- 不要让两个写入 Agent 同时修改同一工作区；
- 为步骤设置超时和输出大小限制；
- 把 chain 的 `{previous}` 和 Workflow 上游输出视为不可信任务数据，不应让它覆盖角色安全边界；
- 在 CI 中对总运行时、Token、费用和磁盘设置外部配额；
- Workflow 定义纳入代码评审，禁止从未验证来源直接执行。

## 6. 汽车软件使用边界

LLM 可以辅助发现问题，但不能独立生成以下结论：

- ISO 26262 功能安全符合性；
- Automotive SPICE 过程符合性；
- ISO/SAE 21434 网络安全符合性；
- MISRA C/C++ 零违规或正式偏离批准；
- AUTOSAR 规范符合性；
- 实时性、WCET、栈使用量、竞态自由或硬件行为证明。

所有输出应由具备职责授权的工程师复核，并结合批准版本的编译器、静态分析器、单元/集成/HIL 测试、需求追踪和配置管理证据。

高风险关注项包括：

- ISR/任务上下文、锁、优先级反转与共享内存；
- 未定义行为、整数转换、边界、端序、对齐和 volatile；
- 看门狗、故障降级、NVM 一致性与上电状态；
- CAN/LIN/Ethernet 解析、UDS 安全访问与诊断会话状态；
- Bootloader、固件更新、签名和密钥材料；
- 自动生成代码与手写代码边界。

这些任务建议默认只读，并在专用审查 Workflow 中运行。

## 7. 试点上线清单

- [ ] 明确允许的仓库、分支、数据等级和模型供应商
- [ ] 使用企业账户、短期 Key 和费用配额
- [ ] 在容器/VM/受管远程执行器运行
- [ ] 限制工作区挂载与网络出口
- [ ] 禁止生产/签名/车辆凭据进入 Agent 环境
- [ ] `allowProjectAgents` 保持关闭或经过签名审核
- [ ] 对每个 Profile 评审 `systemPrompt`、工具和 `contextPolicy.projectRules`
- [ ] 评审自动加载的 `AGENTS.md` 与项目 Skill；确认 `CLAUDE.md` 未被自动加载
- [ ] 所有写入经过 Diff 和人工批准
- [ ] JSON 契约结果仍经过代码证据、编译、静态分析与测试验证
- [ ] 记录任务包、模型、代码版本、规则文件、工具执行和审批人
- [ ] 完成数据泄露、误改和模型不可用应急演练
