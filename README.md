# ATEVA Agent

ATEVA Agent 是面向嵌入式汽车软件团队的企业编码智能体。当前稳定版本为 **v0.1.1（2026-07-30）**，提供本地 CLI、代码理解与修改、构建测试、Git/SVN 代码审查、隔离 Subagent，以及可声明和恢复的 Workflow。所有用户可见命令、配置目录、事件命名和 Agent 身份均使用 **ATEVA Agent** 品牌。

> 当前仓库仍是第一阶段 MVP，适合在受控开发环境中试用。v0.1.1 新增 SVN 远程仓库评审、自包含 HTML 报告和 Windows 内置 `rg`/`fd` 工具；它不是功能安全工具，也不能替代 MISRA 静态分析器、编译器诊断、测试、评审签字或 ISO 26262 / ASPICE 过程证据。

## 当前进展

- 核心 CLI/TUI、会话管理、模型严格白名单、Agent Profile、Subagent、Workflow、ACP、LSP 和自动代码验证已经可用。
- 长任务与 Workflow 已具备 SQLite 检查点、心跳/watchdog、显式副作用确认和中断后续跑；TUI 可图形化浏览 Workflow 历史。
- 代码评审已覆盖本地 Git Diff，以及无需预建工作副本的 Git/SVN 远程仓库；支持简化 Markdown 规则、确定性 Gate、Markdown/JSONL 和可选自包含 HTML 报告。
- 工具治理已具备统一 Allow/Ask/Deny 策略、命令链分段检查、工作区路径边界和可选 Docker/Podman Shell 隔离。
- 企业 WebUI、VS Code 扩展、远程执行器、网络出口治理、持久 Workflow 产物和审批节点尚未交付，详见文末路线图。

## 已交付能力

- `ateva-agent` 独立品牌 CLI 与 `ateva.*` 事件命名空间
- 连接公网或本地 LLM API，并以 `models.json` 严格白名单选择 provider、model 和 thinking level
- 代码库检索、读取、编辑、命令执行、构建与测试
- ACP v1 stdio Agent 接口，可被支持 ACP 的编辑器或客户端启动
- LSP 3.18 客户端与只读 Agent 工具，可查询诊断、定义、引用和 Hover
- 本地 Git Diff 与 Git/SVN 远程仓库代码审查，可输出 Markdown、JSONL 和自包含 HTML 报告
- 通用代码审查，以及嵌入式 C/C++、RTOS、AUTOSAR、CAN、UDS 关注项审查
- 内置 `coder`、`scout`、`planner`、`worker`、`reviewer`、`automotive-reviewer`、`verifier` 七个 Agent Profile
- Subagent `single`、`parallel`、`chain` 三种编排模式，支持结构化任务包并兼容旧 `task` 字符串
- 每个子任务可指定独立模型、System Prompt、受控项目规则和 text/JSON 输出契约
- YAML/JSON Workflow：顺序、并行、超时、重试、取消、输入模板、SQLite 检查点和安全续跑
- 长任务 Harness：24 小时默认预算、心跳租约、watchdog、四类死循环保护和进程重启恢复
- Shell 命令链逐段 Allow/Ask/Deny，以及可选 Docker/Podman shell sandbox
- Workflow 历史图形化 TUI、安装脚本、显式产品更新和多 Provider soak/真实 TTY 测试工具
- Windows 便携包内置 `rg`/`fd`，不要求员工预装代码搜索工具
- 用户级与项目级 Agent/Workflow 发现，以及 JSON/JSONL 输出
- 会话、凭据、模型和工作流全部存放在 ATEVA Agent 自有目录

WebUI 和 VS Code 扩展不在本次交付范围内。按产品决定，本次也不实现网络域名白名单、CPU 配额或磁盘配额；容器适配器只负责 shell 进程隔离。本阶段也不接入 RAG、向量数据库或外部知识库；代码知识来自受控任务包以及 Agent 按需调用的仓库文件工具。

## 架构

![ATEVA Agent 企业 Agent 架构](docs/architecture/ateva-agent-architecture.png)

核心调用链如下：

```text
ATEVA Agent CLI
  └─ ATEVA Interactive TUI
       ├─ ATEVA Inline Extension
       │    ├─ Agent Registry / Agent Profile
       │    ├─ Subagent Orchestrator ── single / parallel / chain
       │    ├─ Workflow Engine ── single / sequence / parallel
       │    └─ LSP Client ── diagnostics / definition / references / hover
       └─ ATEVA Runtime Adapter
ACP Client ── stdio/NDJSON ── ATEVA ACP Adapter ── ATEVA Runtime Adapter
            ├─ ATEVA Interactive Runtime ── 交互会话
            └─ ATEVA Long-task Harness ── 非交互长任务、检查点与循环保护
                 └─ 企业选择的公网或本地 LLM API
```

详细设计见[第一阶段架构](docs/architecture-phase1.md)。

## 环境要求

- Node.js 22.19.0 或更高版本
- npm 11 或兼容版本
- Git
- Windows 优先；`bash` 工具在 Windows 上建议通过 Git for Windows 或 WSL 提供
- 至少一个受支持模型供应商的 API Key

## 安装与构建

```powershell
git clone <your-ateva-agent-repository>
Set-Location ateva-agent
npm install
npm run check
npm run build
npm link
ateva-agent --help
```

不希望使用全局链接时，可直接运行：

```powershell
node .\dist\cli\index.js --help
```

## 快速开始

### 1. 初始化 ATEVA Agent

```powershell
ateva-agent config init
ateva-agent config set provider openai
ateva-agent config set model openai/<approved-model-id>
ateva-agent config show
ateva-agent model list --all
ateva-agent doctor
```

Windows 默认数据目录为 `%LOCALAPPDATA%\ATEVA Agent`。可通过 `ATEVA_AGENT_HOME` 覆盖：

```powershell
$env:ATEVA_AGENT_HOME = "D:\ATEVAAgentData"
```

### 2. 设置模型与 API Key

建议把默认 provider/model 写入 `config.json`，把密钥留在环境变量或企业密钥管理系统中。不要把密钥写入仓库、Workflow、Prompt 或日志。

```json
{
  "provider": "openai",
  "model": "openai/<approved-model-id>",
  "thinkingLevel": "medium",
  "defaultAgent": "coder",
  "maxParallelAgents": 4,
  "maxWorkflowSteps": 64,
  "sessionPersistence": true,
  "automaticCodeVerification": true,
  "allowProjectAgents": false,
  "toolOutputCompression": true,
  "toolOutputCompressionThresholdBytes": 16384,
  "toolOutputCompressionTargetBytes": 8192,
  "contextToolsMode": "additive",
  "shellCommandPolicy": "allow",
  "shellAskNonInteractive": "deny",
  "mcpProxyEnabled": false,
  "mcpProxyTimeoutMs": 10000,
  "telemetry": false
}
```

PowerShell 7 中，可在当前终端临时输入密钥而不回显：

```powershell
$env:OPENAI_API_KEY = Read-Host -MaskInput "OPENAI_API_KEY"
ateva-agent run --provider openai --model openai/<approved-model-id> "概览当前项目架构"
Remove-Item Env:OPENAI_API_KEY
```

常用供应商环境变量：

| Provider ID | 环境变量 |
|---|---|
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `google` | `GEMINI_API_KEY` |
| `azure-openai-responses` | `AZURE_OPENAI_API_KEY`，并按企业 Azure 配置补充 endpoint 等变量 |

截至 **2026-07-30**，本文模型示例已按厂商官方资料更新。示例只用于说明配置格式，不代表企业已经完成供应商、区域、成本或数据合规审批：

| 场景 | 当前示例模型 | 官方资料 |
|---|---|---|
| OpenAI 旗舰能力 | `gpt-5.6-sol` | [OpenAI GPT-5.6 模型指南](https://developers.openai.com/api/docs/guides/latest-model) |
| Anthropic 速度与能力平衡 | `claude-sonnet-5` | [Anthropic 模型概览](https://platform.claude.com/docs/en/about-claude/models/overview) |
| Google 稳定 Flash | `gemini-3.6-flash` | [Gemini 模型列表](https://ai.google.dev/gemini-api/docs/models) |
| 本地/私有化编码 | `Qwen/Qwen3-Coder-Next` | [Qwen3-Coder-Next 模型卡](https://huggingface.co/Qwen/Qwen3-Coder-Next) |

模型 ID 和可用区域会继续变化。实际启用前应再次检查厂商文档，并运行 `ateva-agent model list --all` 确认当前 ATEVA 运行时的内置元数据；尚未进入内置目录的模型必须通过 `models` 数组补齐并复核上下文、输出上限和推理能力。

ATEVA Agent 把数据目录中的 `models.json` 作为严格模型白名单。只有在 `providers.<provider>.models[]` 中定义，或在内置 Provider 的 `providers.<provider>.modelOverrides` 中按模型 ID 明确声明的模型，才会出现在 `/model`、`ateva-agent model list` 和运行时解析中。未在白名单中声明的内置模型不会因为已设置 API Key 或 Provider 环境变量而自动显示；Provider 只配置 `baseUrl`、`apiKey`、`headers` 或 `compat`，但没有列出 `models` 或 `modelOverrides` 时，该 Provider 不提供任何可选模型。

交互会话已经运行时也可以修改 `models.json`：关闭当前选择器后再次执行 `/model`，模型注册表会在同一会话内重新读取文件，不需要重启 CLI。文件缺失或白名单为空时不会回退到内置模型目录，而是返回空列表并提示没有已配置或可用的模型；JSON 无效或不符合 Schema 时同样保持空目录，启动诊断和模型选择器会显示具体解析或字段错误。修正文件后重新打开 `/model` 即可恢复。`ateva-agent model list --all` 遵循相同策略。

下面是符合当前 `models.json` Schema 的最小本地 OpenAI-compatible provider 示例。`contextWindow` 和 `maxTokens` 应按实际部署的模型能力填写：

```json
{
  "providers": {
    "ateva-local": {
      "baseUrl": "http://127.0.0.1:8000/v1",
      "api": "openai-completions",
      "apiKey": "local-no-auth",
      "models": [
        {
          "id": "Qwen/Qwen3-Coder-Next",
          "name": "Qwen3-Coder-Next",
          "contextWindow": 262144,
          "maxTokens": 65536,
          "reasoning": false
        }
      ]
    }
  }
}
```

即使本地服务不校验密钥，`apiKey` 也必须保留一个非空占位值，否则该模型不会出现在可用模型选择器中。接入需要鉴权的企业网关时，不要在文件中写真实密钥；建议将其改为 `"apiKey": "$ATEVA_LLM_GATEWAY_KEY"`，并由企业密钥管理系统设置对应环境变量。

如果要使用内置 Provider 的模型，也必须显式列出。例如，`modelOverrides` 的键本身就是白名单中的模型 ID；空对象表示沿用该模型的内置元数据：

```json
{
  "providers": {
    "openai": {
      "modelOverrides": {
        "gpt-5.6-sol": {}
      }
    },
    "anthropic": {
      "modelOverrides": {
        "claude-sonnet-5": {}
      }
    }
  }
}
```

仅设置 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY` 不会让其他模型出现。空 `modelOverrides` 也只适用于当前运行时已包含元数据的模型；如果厂商刚发布的新模型尚未进入内置目录，应使用前一示例的 `models` 数组逐个声明并填写经过核对的元数据。

在会话中打开模型选择器。直接输入文字会进行模糊搜索，使用方向键移动，按 `Enter` 选择，按 `Esc` 或 `Ctrl+C` 取消；也可以用 `Ctrl+L` 直接打开选择器。如果打开选择器后才修改 `models.json`，先取消并再次执行 `/model` 即可重新加载：

```text
/model ateva-local
→ Qwen/Qwen3-Coder-Next [ateva-local]
```

选择成功后会保留当前对话上下文，并同时更新交互设置与 ATEVA `config.json` 的默认模型；如果 ATEVA 默认配置保存失败，TUI 会显示警告。若旧 `config.json` 指向了已从白名单移除的模型，启动时会改用当前实际可用模型并修复默认路由，而不会重新启用旧模型。`config.json` 中对应的默认值会更新为：

```json
{
  "provider": "ateva-local",
  "model": "ateva-local/Qwen/Qwen3-Coder-Next"
}
```

本地推理服务暴露的模型 ID 可能因 vLLM、SGLang、Ollama 或企业网关的启动参数而不同；`models[].id` 必须与服务实际接受的 `model` 值一致。

`ATEVA_AGENT_API_KEY` 可作为 `chat`、`run`、`agent run`、Workflow 和 Subagent 的进程内临时覆盖；生产环境仍建议使用供应商标准变量或企业密钥代理。避免在共享终端使用命令行明文参数传递密钥，因为命令历史和进程列表可能泄露它。完整建议见[安全指南](docs/security.md)。

### 3. 使用终端 TUI 持续交互

推荐使用显式的 `chat` 命令进入多轮会话：

```powershell
Set-Location D:\workspace\ecu-app
ateva-agent chat
```

在真实终端中直接运行 `ateva-agent` 会先打开 ATEVA 会话中心；显式运行 `ateva-agent chat` 则直接进入当前工作目录的新对话。会话中心按项目与“无项目”范围汇总全部会话，宽终端显示项目、会话和详情三栏，窄终端自动使用单栏。聊天中输入 `/sessions` 可随时重新打开。

TUI 支持多轮上下文、Markdown、工具调用卡片、Diff、会话树与历史恢复。常用内置命令包括 `/model [search]`、`/settings`、`/session`、`/new`、`/resume`、`/tree`、`/compact`、`/hotkeys` 和 `/quit`；ATEVA Inline Extension 另外提供 `/goal`、`/plan`、`/skills`、`/mcp`、`/sessions`、`/agents`、`/agent [id]`、`/workflows`、`/workflow [name] [key=value ...]`、`/workflow-history`。

`/goal <目标>` 会把目标作为会话状态持久化；`/plan` 为当前目标生成结构化计划，`/plan show` 查看，`/plan clear` 清理，`/plan set 步骤一 | 步骤二` 可手工设置。模型通过 `ateva_update_plan` 更新步骤状态，同一时间最多一个步骤为 `in_progress`，所有步骤完成后才能 `/goal complete`。Skill 可用 `/skills [search]` 查看，并通过 `/skill:<name> [args]` 显式调用；`/mcp` 列出代理状态与服务器，`/mcp search <query>`、`/mcp schema <server> [tool]` 和 `/mcp auth-check <server>` 用于按需发现。

`/model` 每次打开都会热刷新 `models.json`，且只显示该文件明确允许的模型；切换后保留当前会话上下文，并把 provider/model 保存为后续会话的默认值。Agent 运行时按 `Esc` 可中断；编辑器为空时按 `Ctrl+D` 退出，`Ctrl+C` 用于清空编辑器，连续两次 `Ctrl+C` 也可退出。`Ctrl+L` 打开模型选择器，`Ctrl+P`/`Shift+Ctrl+P` 循环模型，`Shift+Tab` 循环 thinking level，完整快捷键以 `/hotkeys` 的当前运行时显示为准。

```powershell
ateva-agent chat -C .\ecu-app --agent coder --thinking high
ateva-agent chat --provider openai --model openai/<approved-model-id> --no-session
```
无项目对话使用 ATEVA Home 下的托管工作目录，不会被归入当前 Git 项目：

```powershell
ateva-agent chat --global
ateva-agent run --global "解释一段与项目无关的技术问题"
```

会话中心快捷键：`↑/↓` 选择、`Tab` 切换项目、`v` 切换活动/归档视图、`/` 搜索、`Enter` 恢复、`a` 归档或恢复、`r` 重命名、`d` 删除。归档只改变目录状态，不删除 JSONL 转录；删除会要求确认。删除当前正在使用的会话时，ATEVA 会先切换到一个新会话，再永久删除旧转录。

同样的管理能力也提供脚本化 CLI：

```powershell
ateva-agent session list
ateva-agent session list --project D:\workspace\ecu-app
ateva-agent session list --global
ateva-agent session list --archived
ateva-agent session archive <session-id>
ateva-agent session restore <session-id>
ateva-agent session rename <session-id> "新的标题"
ateva-agent session delete <session-id>
```

完整说明见 [CLI/TUI 交互指南](docs/cmd-interactive.md)。只执行一次任务并退出时使用 `run`：

```powershell
ateva-agent run "分析这个仓库并给出最小改动方案"
ateva-agent run -C .\ecu-app "修复编译错误并运行相关测试"
ateva-agent run --thinking high --no-session "检查 CAN 信号解析的边界条件"
```

Prompt 也可以从 stdin 输入：

```powershell
Get-Content .\task.md | ateva-agent run
```

机器消费输出使用 JSONL：

```powershell
ateva-agent run --json "只读分析诊断模块"
```

### 4. 对 Git 或 SVN 远程仓库执行代码评审

ATEVA Agent 只负责代码评审，不创建或管理 CI Pipeline、Runner、Webhook 或合并策略。它既可以由工程师直接运行，也可以作为普通命令被 GitLab Runner、Jenkins 等外部系统调用。远程仓库支持 Git 和 SVN。

工程师只需在 Markdown 中写评审范围、检查重点和报告要求，不需要填写 `apiVersion`、并发数、分片大小或 Gate 等技术字段。ATEVA Agent 会采用产品默认值并把整份规则交给评审 Agent 执行；YAML frontmatter 仅作为高级可选配置保留。

把规则文件放入统一规则目录。查看当前目录：

```powershell
ateva-agent review rules
```

默认规则目录是 `<ATEVA_AGENT_HOME>\review-rules`；Windows 默认位置为 `%LOCALAPPDATA%\ATEVA Agent\review-rules`。例如放入 `peps.md` 后，可以评审 Git：

```powershell
ateva-agent review --repo https://git.example.com/team/ecu-app.git --peps --branch release/2026.07
```

SVN URL 会自动识别；把 SVN 专用规则保存为 `peps-svn.md` 后，可直接执行：

```powershell
ateva-agent review --repo "https://192.168.8.127:8443/svn/BCM_Geely_SS21_ZCUD_CYT4BF_SW/trunk/M7_Dual/SS21_ZCUD_CYT4BF/Appl/Source" --peps-svn --output-dir "D:\Developer\workspace\ateva-codereview\report"
```

`--peps` 和 `--peps-svn` 分别解析为规则目录中的 `peps.md` 和 `peps-svn.md`。也可以使用显式形式 `--rule peps-svn`，或通过 `--spec D:\rules\peps-svn.md` 临时选择任意规则文件。设置 `ATEVA_REVIEW_RULES_DIR` 可以覆盖统一规则目录。

Git 默认评审 `HEAD~1..HEAD`。SVN 默认比较所选路径最近两次有效修订，并在报告中保留 `r<base> → r<head>`；需要固定 SVN 基线时使用 `--base r12345`。对于不能自动识别的 SVN HTTP(S) 地址，追加 `--vcs svn`。SVN 的 trunk、branch 或 tag 应直接写入 URL，不使用 `--branch`。

用户不需要提前维护工作副本。CLI 会在隔离临时目录中获取两个版本、生成受限 diff、完成评审后清理临时目录。SVN 外部引用默认不拉取。SVN CLI 使用本机凭据与证书缓存；Windows 会自动查找 PATH 和 TortoiseSVN 常见安装路径，也可通过 `ATEVA_SVN_COMMAND` 指定 `svn.exe`。首次连接内网 SVN 时，可先运行一次 `svn info <url>` 完成凭据和证书配置。

报告默认写入命令执行目录的 `.ateva-review`；`--output-dir` 支持绝对路径。纯 Markdown 规则明确要求 HTML 报告时，还会生成自包含的 `review-report.html`。需要在 Runner 中禁用交互输入时追加 `--ci`。Runner 仍然只是执行同一条 `ateva-agent review` 命令，CI 生命周期不属于 ATEVA Agent。

需要调试规则或预览本地 Git 工作树的评审范围时，仍可使用底层命令：

```powershell
ateva-agent review validate .\review-spec.md
ateva-agent review plan .\review-spec.md --base <base-sha> --head <head-sha>
ateva-agent review run .\review-spec.md --base <base-sha> --head <head-sha>
```

`review plan` 只做本地 Git 分析，不调用模型。完整 ReviewSpec 配置说明见 [代码评审文档](docs/code-review-ci.md)，汽车电子嵌入式 C 的可编辑模板见 [examples/reviews/automotive-embedded-c.md](examples/reviews/automotive-embedded-c.md)。
### 5. 使用专用 Agent

```powershell
ateva-agent agent list
ateva-agent agent run scout "定位 UDS 0x22 服务的数据流"
ateva-agent agent run automotive-reviewer "审查 src/diag 下的整数转换和并发风险"
ateva-agent agent run verifier "运行最小相关构建与测试，不修改源码"
```

| ID | 用途 | 是否允许修改 |
|---|---|---|
| `coder` | 通用理解、实现、构建和测试；主 Agent 可调用 Subagent | 是 |
| `scout` | 代码侦察、符号定位、影响分析 | 否 |
| `planner` | 基于仓库证据制定实现计划 | 否 |
| `worker` | 聚焦实现、构建和测试 | 是 |
| `reviewer` | 正确性、回归、可维护性与测试审查 | 否 |
| `automotive-reviewer` | 嵌入式 C/C++、RTOS、AUTOSAR、CAN/UDS 风险审查 | 否 |
| `verifier` | 执行构建、测试和诊断，不编辑源码 | 否 |

### 自动代码验证

`automaticCodeVerification` 默认开启。`coder`、`worker` 以及同时具备文件修改和 Shell 工具的自定义 Profile 在成功执行 `edit` 或 `write` 后，会在同一会话中自动追加一次验证回合。验证回合会检查本次改动，选择最小相关测试、类型检查、构建、lint 或静态诊断；如果失败由本次改动引起，则修复后重跑。最终结果必须列出实际执行的命令和结果，无法执行时必须说明阻塞原因。

只读问答、没有产生文件改动的任务、失败的写入操作以及 `reviewer`/`verifier` 不触发额外回合。每个用户任务最多自动追加一次，避免验证修复再次递归触发。需要关闭时运行：

```powershell
ateva-agent config set automaticCodeVerification false
```

“只读”是 Profile 的工具约束，不是操作系统安全边界；Agent 运行仍应放在最小权限账户、容器或受管沙箱中。

## Subagent

主 `coder` Agent 可调用内置 `subagent` 工具：

- `single`：把一个边界清晰的任务交给一个专用 Agent。
- `parallel`：最多同时描述 8 个互相独立的任务；实际并发由 `maxParallelAgents` 控制。
- `chain`：顺序执行，后一步使用 `{previous}` 接收上一步输出；任一步失败即停止。

例如：

```powershell
ateva-agent run "先让 scout 定位诊断请求入口，再让 planner 基于侦察结果给出实现计划，使用 chain，不要修改代码"
ateva-agent run "并行调用 reviewer 和 automotive-reviewer 审查当前改动，最后汇总严重问题"
```

每个子任务使用独立、非持久会话，不继承父会话历史；子目录必须位于父工作区内，子 Agent 不会再次获得 Subagent 工具。新调用应通过结构化 `packet` 传递 `objective`、`scope.paths/symbols`、`constraints`、`contextRefs` 和 `acceptanceCriteria`，旧 `task` 字符串仍兼容并会归一化为只含目标的任务包。

```json
{
  "agent": "automotive-reviewer",
  "packet": {
    "objective": "审查 UDS DID 读取路径的边界和并发风险",
    "scope": { "paths": ["src/diag"], "symbols": ["Diag_ReadDid"] },
    "constraints": ["只读", "只报告有代码证据的问题"],
    "contextRefs": [{ "kind": "file", "value": "docs/diagnostics/uds.md" }],
    "acceptanceCriteria": ["每项包含严重度、位置、证据、影响和修复建议"]
  },
  "outputContract": {
    "format": "json",
    "required": ["summary", "findings"],
    "properties": {
      "summary": { "type": "string" },
      "findings": { "type": "array" }
    },
    "additionalProperties": false
  }
}
```

JSON 契约要求完整输出是单个 JSON 对象；代码围栏、额外文字、缺失/额外字段和顶层类型错误都会使任务失败。支持 `string`、`number`、`integer`、`boolean`、`object`、`array`、`null` 七种顶层字段类型。实现采用了社区常见的 single/parallel/chain 语义，但代码已纳入 ATEVA Agent 内核，以便统一品牌、输入校验、并发限制、取消、超时、输出校验与工作区边界，而不是在生产环境动态加载未审计插件。

接口、结果字段和完整载荷见[Subagent 指南](docs/subagents.md)。

## Workflow

仓库提供两个可直接校验和执行的示例：

```powershell
ateva-agent workflow validate .\examples\workflows\implement-review.yaml
ateva-agent workflow run .\examples\workflows\implement-review.yaml `
  --input objective="为 UDS DID 读取增加长度校验" `
  --input scope="src/diag"

ateva-agent workflow run .\examples\workflows\automotive-review.yaml `
  --input scope="src"
```

工作流自动发现目录：

- 用户级：`%LOCALAPPDATA%\ATEVA Agent\workflows`
- 项目级：`<workspace>\.ateva-agent\workflows`

按名称查找时，用户级定义优先，项目级 Workflow 不能静默覆盖它；需要运行项目级同名定义时请直接传入相对/绝对 YAML、YML 或 JSON 文件路径。

```powershell
ateva-agent workflow list
ateva-agent workflow validate implement-review
ateva-agent workflow run implement-review --input objective="..." --json
ateva-agent workflow runs --status succeeded
ateva-agent workflow show <run-id> --events --json
ateva-agent workflow resume <run-id> --confirm-side-effects
```

完整 Schema、模板表达式、错误策略与限制见[Workflow 参考](docs/workflows.md)。

长任务、重启恢复、Shell 分段策略、容器、更新和 soak 测试见 [Harness 与长任务指南](docs/harness-long-running.md)。

## 自定义 Agent Profile

用户级 Profile 放在 `%LOCALAPPDATA%\ATEVA Agent\agents`。项目级 Profile 放在 `<workspace>\.ateva-agent\agents`，且只有将 `allowProjectAgents` 设为 `true` 后才会加载；项目级 Prompt 是仓库可控输入，只应对可信仓库启用。

Subagent 的模型路由遵循以下规则：

- Profile 配置了完整的 `spec.model: provider/model-id` 时，该 Subagent 使用自己的模型，不受主会话当前模型影响。
- Profile 省略 `spec.model` 时，该 Subagent 继承主会话当前 provider/model；在交互会话中执行 `/model` 后，后续继承型 Subagent 会使用新模型。
- Workflow 引用 Profile 时使用同一优先级：固定模型不被 Workflow 全局路由覆盖，未固定模型才继承全局路由。
- `spec.systemPrompt` 是每个 Profile 必填的独立角色指令。子会话不会继承父会话历史，调用任务应携带完成工作所需的上下文。
- ATEVA Agent 默认自动加载工作区范围内的 `AGENTS.md`；不会自动加载 `CLAUDE.md`。更细粒度的补充规则仍可通过 `spec.contextPolicy.projectRules` 显式选择。
- Skill 默认从用户级 `%LOCALAPPDATA%\ATEVA Agent\runtime\skills`、项目级 `<workspace>\.ateva-agent\skills` 和 `<workspace>\.agents\skills` 自动发现；嵌套工作目录会沿父目录继承到工作区根。

例如，把只读侦察角色保存为用户级文件 `%LOCALAPPDATA%\ATEVA Agent\agents\ecu-scout.yaml`，让它使用企业本地模型：

```yaml
apiVersion: ateva-agent/v1
kind: AgentProfile
metadata:
  name: ecu-scout
  displayName: ECU Scout
spec:
  description: 只读定位嵌入式 ECU 代码入口、调用链和影响面
  model: ateva-local/Qwen/Qwen3-Coder-Next
  systemPrompt: |
    你是 ATEVA Agent 的 ECU 代码侦察 Subagent。
    只读分析代码，返回文件、符号、调用链和测试位置；不要修改文件。
  tools: [read, grep, find, ls]
  thinkingLevel: medium
  timeoutMs: 300000
```

再把审查角色保存为项目级文件 `<workspace>\.ateva-agent\agents\ecu-reviewer.yaml`，让它使用另一 Provider 的审查模型：

```yaml
apiVersion: ateva-agent/v1
kind: AgentProfile
metadata:
  name: ecu-reviewer
  displayName: ECU Reviewer
spec:
  description: 只读审查嵌入式汽车软件缺陷、回归与验证缺口
  model: anthropic/claude-sonnet-5
  systemPrompt: |
    你是 ATEVA Agent 的嵌入式汽车代码审查 Subagent。
    只报告有代码证据的问题，给出严重级别、文件位置、影响和最小修复建议。
  contextPolicy:
    projectRules:
      - rules/common-engineering.md
      - rules/automotive-review.md
  tools: [read, grep, find, ls]
  thinkingLevel: high
  timeoutMs: 420000
```

启用并检查项目级 Profile：

```powershell
ateva-agent config set allowProjectAgents true
ateva-agent agent list --json
ateva-agent run "并行调用 ecu-scout 和 ecu-reviewer 分别完成影响分析和代码审查"
```

示例中的模型必须已出现在 ATEVA Agent 模型目录中，并为各自 Provider 配置好凭据。若希望某个自定义角色继承主会话模型，只需删除该 Profile 的 `model` 字段。`projectRules` 相对运行时 `contextRoot` 解析，最多 16 个文件、单文件 64 KiB、总计 256 KiB；绝对路径、`..`、缺失文件及符号链接/junction 越界会被拒绝。自动发现的 `AGENTS.md` 与 Skill 同样属于仓库可控输入，使用前必须评审。

Profile ID 必须以小写字母开头，只能包含小写字母、数字和 `-`，长度 2–64；目录加载不能覆盖内置或已加载的同名 ID。未注册的工具名不会被运行时启用。完整配置示例见 [`examples/agents/automotive-reviewer.yaml`](examples/agents/automotive-reviewer.yaml)，设计和边界见 [Subagent 指南](docs/subagents.md)。

## ACP 与 LSP

ATEVA Agent 可作为 ACP v1 Agent 被编辑器或其他客户端通过 stdio 启动：

```powershell
ateva-agent acp
```

它也可作为 LSP 3.18 Client 调用现有语言服务器。ATEVA 不捆绑 clangd、rust-analyzer、pyright、gopls 或 TypeScript Language Server；安装所需服务器后可查看和查询：

```powershell
ateva-agent lsp list
ateva-agent lsp diagnostics .\src\main.cpp
ateva-agent lsp definition .\src\main.cpp --line 42 --character 17
```

内置 Agent 会在需要语言级语义信息时调用只读 `lsp` 工具。服务器命令只从用户级 `lsp.json` 读取，仓库不能注入可执行命令。协议能力、配置格式、客户端接入方式和安全边界见 [ACP 与 LSP 集成](docs/acp-lsp.md)。

## 上下文工具与输出压缩

ATEVA Agent 提供 `ateva_shell`、`ateva_read`、`ateva_grep`、`ateva_find`、`ateva_ls`。默认 `additive` 模式保留内置工具并增加 Ateva 工具；`replace` 模式用 Ateva 工具替换对应的 `bash/read/grep/find/ls`；`off` 只使用原工具。

`ateva_read` 支持 `smart`、`full`、`outline`、`signatures`、`pruned`。读取和搜索工具拒绝解析到当前工作区之外的路径，并对文件大小、遍历目录和返回数量设置上限。

普通 `bash` 结果超过阈值后会按固定优先级选择专用 reducer：`git status/diff/log`、`dotnet build/test`、`tsc`/`npx tsc`、`kubectl get/describe`、`npm`/`pnpm`/`yarn`，其余命令进入 `generic`。Generic 依次清除 ANSI、折叠空行、过滤进度、压缩连续重复行，并在超过 500 行时保留首尾与中间错误/警告；如果 reducer 结果仍超过 ATEVA 的字节预算，再执行第二层确定性裁剪。

由于内置 Bash 已有 50 KiB/2000 行上限，该路径保存的是进入 Ateva 压缩器时的精确结果。使用 `ateva_shell` 时，原始 stdout/stderr 流在底层上限之前直接写入用户级 evidence，再把压缩结果送入模型；因此对大型构建和测试建议使用 `ateva_shell`，或启用 `replace`。Reducer 是内置 TypeScript 实现，不安装、启动或动态调用 Hypa。

所有内置工具、ATEVA 上下文工具和 MCP proxy 调用都会先经过统一 ToolPolicyEngine。用户级 `%LOCALAPPDATA%\ATEVA Agent\policy.json` 支持按顺序 first-match 的工具/命令 glob 规则，以及 `allow`、`ask`、`deny` 三种结果：

```json
{
  "version": 1,
  "mode": "additive",
  "rules": [
    {
      "id": "allow-status",
      "decision": "allow",
      "tools": ["shell"],
      "commands": ["git status*"]
    },
    {
      "id": "confirm-writes",
      "decision": "ask",
      "tools": ["edit", "write"]
    },
    {
      "id": "deny-force-push",
      "decision": "deny",
      "tools": ["shell"],
      "commands": ["git push *--force*"]
    }
  ]
}
```

`additive` 模式中，未命中的 Shell 调用继续使用 `shellCommandPolicy`，其他工具默认允许；`replace` 模式中未命中调用默认拒绝，也可用顶层 `defaultDecision` 显式改变。工具别名会归一化，例如 `bash`/`ateva_shell` 匹配 `shell`，`ateva_read` 匹配 `read`。命令 glob 匹配完整命令字符串，不会把命令链拆成语义 AST。非交互模式遇到 `ask` 时仍按 `shellAskNonInteractive` 确定性处理，默认拒绝：

```powershell
ateva-agent config set contextToolsMode replace
ateva-agent config set shellCommandPolicy ask
ateva-agent config set shellAskNonInteractive deny
ateva-agent config set toolOutputCompressionThresholdBytes 32768
ateva-agent config set toolOutputCompressionTargetBytes 12288
```

交互 TUI 可执行 `/context-output` 查看上下文工具模式、策略来源/规则数量、压缩命中次数、节省量、最近 evidence 和错误。`policy.json` 在新会话启动时严格校验并加载；修改后需新建或重开会话。

### 可选 MCP proxy

`mcpProxyEnabled` 默认关闭。启用后只向模型注册一个 `ateva_mcp_proxy`，支持 `list/search/schema/invoke/auth_check`；服务与工具 schema 按需获取，不把全部 MCP schema 一次性注入上下文。

用户级 `mcp.json` 使用常见的 `mcpServers` 格式：

```json
{
  "mcpServers": {
    "local-tools": {
      "command": "node",
      "args": ["C:/approved/mcp-server.js"]
    },
    "internal-http": {
      "url": "https://mcp.example.internal/mcp",
      "headers": {
        "Authorization": "Bearer <managed-token>"
      }
    }
  }
}
```

```powershell
ateva-agent config set mcpProxyEnabled true
ateva-agent config set mcpProxyTimeoutMs 15000
```

MCP stdio 命令和 HTTP 地址只从用户级配置读取。启用前应审查服务端代码、网络地址、凭据和数据出站策略。

## 配置目录

| 内容 | Windows 默认路径 |
|---|---|
| 主配置 | `%LOCALAPPDATA%\ATEVA Agent\config.json` |
| 凭据存储 | `%LOCALAPPDATA%\ATEVA Agent\credentials.json` |
| 模型严格白名单 | `%LOCALAPPDATA%\ATEVA Agent\models.json` |
| LSP 服务器配置 | `%LOCALAPPDATA%\ATEVA Agent\lsp.json` |
| MCP proxy 配置 | `%LOCALAPPDATA%\ATEVA Agent\mcp.json` |
| TUI 设置、快捷键与运行时资源 | `%LOCALAPPDATA%\ATEVA Agent\runtime` |
| 会话 JSONL 转录 | `%LOCALAPPDATA%\ATEVA Agent\sessions` |
| 会话目录、项目归属与归档状态 | `%LOCALAPPDATA%\ATEVA Agent\sessions.sqlite` |
| 无项目对话工作目录 | `%LOCALAPPDATA%\ATEVA Agent\workspace` |
| Agent Profile | `%LOCALAPPDATA%\ATEVA Agent\agents` |
| Workflow | `%LOCALAPPDATA%\ATEVA Agent\workflows` |
| 工具输出证据与日志目录 | `%LOCALAPPDATA%\ATEVA Agent\artifacts`、`logs` |

Linux/macOS 默认位于 `$XDG_CONFIG_HOME/ateva-agent`，未设置 XDG 时为 `~/.config/ateva-agent`。

## 作为 SDK 二次开发

构建产物同时提供 ATEVA Agent 的 TypeScript API。企业 WebUI、VS Code 扩展或内部服务应依赖这个公开入口，不要直接引用底层引擎包：

```ts
import {
  AtevaRuntimeFactory,
  RuntimeSubagentInvoker,
  SubagentOrchestrator,
  loadAgentRegistry,
} from "ateva-agent";

const cwd = process.cwd();
const registry = await loadAgentRegistry({ cwd });
const runtime = new AtevaRuntimeFactory();
const subagents = new SubagentOrchestrator(
  new RuntimeSubagentInvoker({ cwd, registry, runtime }),
);

const result = await subagents.single({
  agent: "reviewer",
  packet: {
    objective: "审查当前工作区改动",
    scope: { paths: ["src", "test"] },
    constraints: ["只读", "只报告有代码证据的问题"],
    acceptanceCriteria: ["每项包含严重度、文件位置、影响和修复建议"],
  },
  outputContract: {
    format: "json",
    required: ["summary", "findings"],
    properties: {
      summary: { type: "string" },
      findings: { type: "array" },
    },
    additionalProperties: false,
  },
});

if (!result.succeeded) throw new Error(result.results[0]?.error);
console.log(result.results[0]?.structuredOutput);
```

公开入口还导出 `AtevaAcpAgent`、`runAcpStdio`、`LspClientManager`、`createLspTool`、`AgentRegistry`、`AtevaWorkflowEngine`、Workflow 加载/校验类型与 ATEVA 事件类型，可作为后续 WebUI 和 VS Code 适配层的稳定内核。底层依赖仅保留在运行时适配器内部。

## 开发命令

```powershell
npm run typecheck
npm test
npm run build
npm run check
```

## 安全与汽车行业边界

- 模型请求会离开本机并到达所选公网供应商。先完成供应商、区域、数据保留和训练策略审批。
- 仅把完成任务所需的最小代码片段、日志、任务包和显式项目规则提供给模型；机密、密钥、证书、整车数据和个人信息不得进入 Prompt。
- 默认自动加载工作区内的 `AGENTS.md` 和用户级/项目级 Skill；不自动加载 `CLAUDE.md`。这些内容和 `contextPolicy.projectRules` 一样都必须作为 Prompt 输入接受安全评审。
- 本阶段没有 RAG；`contextRefs` 是定位线索，文件内容由 Agent 通过已获准工具按需读取。
- JSON 输出契约只校验结构，不证明结论真实、完整或符合汽车标准。
- 第一阶段没有 OS 级沙箱或逐命令审批弹窗。`coder`/`worker` 可按当前用户权限写文件并执行命令。
- 对不可信仓库、无人值守任务和高风险改动，应使用容器/VM/受管执行器、只读挂载、短期凭据、网络出口白名单和人工 Diff 审批。
- LLM 审查是辅助证据，不构成功能安全、网络安全、MISRA、AUTOSAR 或法规符合性结论。

## 后续路线图（2026-07-30 更新）

- VS Code 扩展：会话侧栏、上下文选择、Diff 预览、逐块批准
- 企业 WebUI：任务、Workflow、Agent、审计与用量视图
- GitLab 集成：Issue/Commit/MR 上下文、Draft MR、评审意见与流水线状态
- 企业治理补齐：在现有工具/命令 Allow/Ask/Deny 与目录边界之上，增加网络出口、密钥代理、集中审批与审计
- 执行隔离增强：在现有 Docker/Podman Shell 隔离之上，增加远程执行器、微虚机、CPU/磁盘配额和嵌入式工具链镜像
- 汽车领域知识包：AUTOSAR Classic、MCAL、诊断、CAN/LIN/Ethernet、MISRA 规则映射
- Workflow 增强：在现有图形化历史、SQLite 检查点和安全续跑之上，增加可视化设计、持久产物和审批节点
- 模型网关、脱敏/DLP、成本配额和供应商路由

## 许可证与第三方

ATEVA Agent 原创源码采用 [MIT License](LICENSE)。第三方组件、依赖来源和适用声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

