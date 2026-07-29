# ATEVA Agent CLI/TUI 交互指南

## 1. 实现基础

ATEVA Agent 是基于 Pi 0.80.10 的二次开发。交互 CLI 直接使用 Pi 的 `AgentSessionRuntime`、`InteractiveMode` 和 `pi-tui`。因此终端中的多行编辑、Markdown 渲染、流式响应、工具调用卡片、Diff、会话树、历史恢复和快捷键行为均沿用 Pi 原生 TUI。

仓库内 `vendor/pi-coding-agent` 是 ATEVA 薄 fork，只维护品牌替换和产品功能裁剪。Agent Profile、Subagent 和 Workflow 由 ATEVA Inline Extension 注入，不改写 Pi 的会话循环。

## 2. 界面与主题

交互界面采用 ATEVA 品牌化设计，全部通过 Pi 扩展点（自定义 Header/Footer/Editor 组件与主题文件）实现，不改动上游会话循环：

- **欢迎页**：启动时显示圆角品牌横幅，包含 ATEVA 标识、版本、当前工作目录、激活的 Agent Profile、模型与 thinking level、会话 ID，以及常用命令提示。窄终端（< 56 列）自动退化为无框紧凑布局。
- **输入框**：圆角边框 + `❯` 提示符；边框颜色沿用 Pi 语义——随 thinking level 从灰到紫渐变，bash 模式（`!` 前缀）变为绿色。命令与文件补全列表直接渲染在输入框内。输入超过一屏时，上下边框内嵌 `↑/↓ N more` 滚动指示。
- **消息渲染**：用户消息为琥珀色加粗文本，左侧带品牌色（青色）竖条贯穿整个消息块；工具卡片为中性深灰底色，左侧状态竖条——进行中灰色、成功绿色、失败红色，随执行结果实时切换。
- **状态栏**：两行布局。第一行是品牌徽标、Agent、模型（含 thinking level）、工作目录（git 分支、会话名）以及右侧轮换的操作提示；第二行左侧是累计 token/成本统计，右侧右对齐显示上下文占用（`context 42.1%/128k`，超过 70% 变黄、90% 变红）。Workflow 执行状态显示为独立的第三行。
- **主题**：内置 `ateva-dark` / `ateva-light` 两套 truecolor 主题，启动时同步到 `%LOCALAPPDATA%\ATEVA Agent\runtime\themes`。首次启动自动写入 `ateva-light/ateva-dark` 并跟随终端明暗背景；之后可用 `/theme` 自由切换，用户的选择不会被覆盖。所有卡片底色都经过 xterm-256 量化校验：在只支持 256 色的终端里会降级为中性灰（palette 235）或品牌深青（palette 23），不会出现亮绿、纯黑等刺眼色块。

## 3. 启动交互会话

完成构建或 `npm link` 后，在 Windows CMD 中进入待处理的代码仓库：

```bat
cd /d D:\path\to\your-project
ateva-agent chat
```

在 stdin/stdout 都是真实终端时，直接运行 `ateva-agent` 会先打开全局会话中心，再从那里恢复已有会话或开始当前工作目录的新会话；显式运行 `ateva-agent chat` 会直接进入聊天。在管道或 CI 中，无参数调用只显示帮助，避免永久等待输入。不使用全局命令时可以运行：

```bat
node D:\path\to\ateva-agent\dist\cli\index.js chat
```

启动时可以覆盖工作目录、Agent Profile、模型和 thinking level：

```bat
ateva-agent chat -C D:\workspace\ecu-app --agent coder --provider openai --model openai/your-approved-model --thinking high
```

`--no-session` 关闭本次会话的磁盘持久化：

```bat
ateva-agent chat --no-session
```

不希望会话归入任何项目时使用托管的无项目工作目录：

```bat
ateva-agent chat --global
ateva-agent run --global "回答一个不依赖代码仓库的问题"
```

## 4. 首次模型配置

```bat
ateva-agent config init
ateva-agent config set provider openai
ateva-agent config set model openai/your-approved-model
ateva-agent config show
ateva-agent doctor
```

API Key 应由企业密钥管理器注入供应商标准环境变量，例如 `OPENAI_API_KEY`。不要把密钥写进仓库、Workflow、Prompt、批处理文件或共享终端历史。

在设置默认 provider/model 前，必须先在 `%LOCALAPPDATA%\ATEVA Agent\models.json` 中明确声明该模型。ATEVA Agent 不展示 Pi 的默认内置目录：只有 `providers.<provider>.models[]` 中定义的模型，以及内置 Provider 的 `providers.<provider>.modelOverrides` 中按 ID 声明的模型，才可显示、选择和运行。只配置 Provider 的 `baseUrl` 或 `apiKey`，或者只设置供应商环境变量，都不会自动加入模型。

启动后直接输入自然语言任务即可进行多轮交互。当前会话会保留上下文；工具调用、文件修改和 Diff 会由 Pi TUI 以结构化卡片显示。

`ateva_shell`、`ateva_read`、`ateva_grep`、`ateva_find`、`ateva_ls` 的卡片标题行会显示工具名与关键参数（如 `ateva_shell npm test (timeout 30s)`、`ateva_grep /foo/ in src (*.ts) limit 10`），风格与内置工具一致；read/ls 的路径带终端超链接（终端支持时）。结果卡片同样与内置工具一致：默认只显示前 15 行（`ateva_ls` 为 20 行），超出部分折叠为 `... (N more lines, ctrl+o to expand)`，按 `Ctrl+O` 展开或收起；输出中的 ANSI 控制字符会在渲染前剥离，避免污染卡片配色。

## 5. Pi 原生命令

ATEVA 薄 fork 当前保留以下 Pi 原生命令：

| 命令 | 用途 |
|---|---|
| `/settings` | 打开 TUI 设置菜单 |
| `/model [search]` | 打开模型选择器，可用参数预填搜索条件 |
| `/scoped-models` | 配置参与快捷键循环的模型集合 |
| `/export [path]` | 导出当前会话，默认 HTML，也可指定 `.html` 或 `.jsonl` |
| `/import <path>` | 从 JSONL 文件导入并继续会话 |
| `/copy` | 复制最后一条 Agent 消息 |
| `/name [name]` | 设置会话显示名称 |
| `/session` | 显示当前会话信息和统计 |
| `/hotkeys` | 显示当前生效的完整快捷键 |
| `/fork` | 从之前的用户消息创建分支 |
| `/clone` | 在当前位置复制当前会话 |
| `/tree` | 打开会话树并切换分支 |
| `/trust` | 保存当前项目的信任决策 |
| `/new` | 使用当前设置开始新会话 |
| `/compact` | 手动压缩当前上下文 |
| `/resume` | 选择并恢复另一个会话 |
| `/reload` | 重新加载快捷键、ATEVA 扩展、主题和受控上下文 |
| `/quit` | 退出 ATEVA Agent |

输入 `/` 后可以通过 TUI 补全查看当前可用命令。产品裁剪未提供认证和分享类交互命令；凭据由环境变量或 ATEVA 配置边界管理。

## 6. ATEVA Inline Extension 命令

| 命令 | 用途 |
|---|---|
| `/goal [objective]` | 查看或设置会话级目标；`complete` 完成，`clear` 清理 |
| `/plan [create|show|clear]` | 生成、查看或清理目标计划；`set step1 | step2` 可手工设置 |
| `/skills [search]` | 列出当前工作区加载的 Skill；使用 `/skill:<name> [args]` 调用 |
| `/mcp [list|search|schema|auth-check]` | 查看 MCP proxy 状态并按需发现服务器、工具和 Schema |
| `/agents` | 打开 Agent Profile 可视化选择器 |
| `/sessions` | 打开会话中心，默认列出当前项目的会话，支持恢复、归档、重命名与删除 |
| `/agent [id]` | 选择指定 Profile；不带参数时打开选择器 |
| `/workflows` | 浏览已发现的 ATEVA Workflow 并选择执行 |
| `/workflow [name] [key=value ...]` | 按名称或路径执行 Workflow，并传入输入参数 |

`/goal` 和 `/plan` 状态保存在当前会话 JSONL 的 ATEVA 自定义条目中，恢复会话或沿同一分支继续时会重建；新会话不会继承旧目标。活动目标与计划会在每轮调用前注入系统上下文，模型使用 `ateva_update_plan` 更新步骤。计划最多 64 步，同一时间最多一个 `in_progress`；仍有未完成步骤时拒绝 `/goal complete`。

Skill 从用户级 `runtime/skills`、工作区 `.ateva-agent/skills` 和 `.agents/skills` 发现。`/skills` 只展示实际已加载的条目，`/skill:<name>` 会展开对应 `SKILL.md`。MCP 只读取用户级 `mcp.json`；默认关闭，启用 `mcpProxyEnabled` 后 `/mcp` 与模型侧 `ateva_mcp_proxy` 共享同一套惰性连接和按需 Schema 发现逻辑。

切换 Agent Profile 会开始一个新会话，使新的独立系统提示词、工具白名单、可选固定模型和受控项目规则完整生效。`coder` 主 Agent 还可以调用内置 `subagent` 工具；每个 Subagent 使用自己的 Profile，可配置独立模型和系统提示词，并接收结构化任务包与输出契约。

Workflow 从用户级 `%LOCALAPPDATA%\ATEVA Agent\workflows` 和项目级 `<workspace>\.ateva-agent\workflows` 发现。执行状态显示在 TUI 状态栏，结束后结果以可见的 ATEVA 自定义消息插入当前会话。

## 7. 全局会话中心

直接启动 `ateva-agent` 或在聊天中输入 `/sessions` 会打开会话中心。会话 JSONL 转录保存在 ATEVA Home 的 `sessions` 目录；`sessions.sqlite` 只保存可重建的目录元数据，例如项目归属、标题、最后打开时间和归档状态。

会话中心采用单列表设计，默认只显示当前项目的会话；标题行带品牌色竖条与项目名，选中行高亮并显示竖条，当前进行中的会话以 `●` 标记。常用按键：

| 按键 | 用途 |
|---|---|
| `↑` / `↓` | 选择会话 |
| `Tab` / `Shift+Tab` | 在当前项目、全部项目、无项目之间切换 |
| `v` | 在活动、归档、全部视图间切换 |
| `/` | 搜索标题、预览、项目、目录、Agent 和模型 |
| `Enter` | 恢复选中会话，可跨项目切换工作目录 |
| `n` | 在当前工作目录开始新会话 |
| `d` | 确认后永久删除转录；删除当前会话时会先切换到一个新会话 |
| `a` | 归档活动会话，或恢复归档会话 |
| `r` | 重命名 |
| `q` / `Esc` | 关闭会话中心 |

归档不会移动或删除 JSONL 文件，因此可以恢复，也不会在后续目录重建时丢失。删除会同时删除受管 `sessions` 目录中的 JSONL 和目录记录。脚本或外部 UI 可使用同一会话服务：

```bat
ateva-agent session list
ateva-agent session list --project D:\workspace\ecu-app
ateva-agent session list --global
ateva-agent session list --archived
ateva-agent session archive <session-id>
ateva-agent session restore <session-id>
ateva-agent session rename <session-id> "新的标题"
ateva-agent session delete <session-id>
```


## 8. `/model` 选择器、热刷新和默认保存

`/model` 使用 Pi 原生可视化选择器：

- 输入文字按 provider、模型 ID 和模型名称进行模糊搜索；
- 使用上/下方向键移动，`Enter` 确认；
- 使用 `Esc` 或 `Ctrl+C` 取消；
- 配置了 scoped models 时，可用 `Tab` 在全部模型和 scoped models 间切换；
- `Ctrl+L` 可以从编辑器直接打开同一个选择器。

每次打开选择器时，`ModelRegistry` 都会先刷新 ATEVA 数据目录中的 `models.json`。因此可以在会话运行期间修改文件，然后取消并重新执行 `/model` 来热加载，无需退出 ATEVA Agent。选择器打开后不会持续监听文件变化，修改文件后重新打开即可。刷新后的列表只包含 `models` 或 `modelOverrides` 明确声明的模型；从文件中删除的模型也会从下一次选择器列表中消失。

如果 `models.json` 缺失或白名单为空，ATEVA Agent 不会回退到 Pi 内置模型，而是返回空列表并提示没有已配置或可用的模型。如果 JSON 无效或不符合 Schema，目录同样为空，启动诊断和模型选择器会显示具体解析/Schema 错误；修正文件后重新打开 `/model` 即可恢复。

选中模型后，Pi 会立即把 provider/model 写入交互设置，ATEVA Inline Extension 同时更新 `%LOCALAPPDATA%\ATEVA Agent\config.json`，供后续会话作为默认模型。当前会话上下文不会因为切换模型而清空；如果 ATEVA 默认配置保存失败，TUI 会明确显示警告。若已有默认值指向已删除或未声明的模型，启动时会选择当前实际可用模型并修复默认路由，而不会让旧模型绕过白名单。

## 9. 默认快捷键与中断

以下是常用默认快捷键；如果企业配置覆盖了快捷键，以 `/hotkeys` 的实时列表为准：

| 快捷键 | 用途 |
|---|---|
| `Esc` | 中断当前 Agent 请求；在选择器中取消 |
| `Ctrl+C` | 清空编辑器；连续两次可退出 |
| `Ctrl+D` | 编辑器为空时退出 |
| `Ctrl+L` | 打开模型选择器 |
| `Ctrl+P` / `Shift+Ctrl+P` | 向前/向后循环 scoped models |
| `Shift+Tab` | 循环 thinking level |
| `Ctrl+O` | 展开或收起工具输出 |
| `Ctrl+T` | 展开或收起 thinking block |
| `Ctrl+G` | 使用外部编辑器编辑输入 |
| `Alt+Enter` | 在 Agent 工作时排队 follow-up 消息 |
| `Alt+Up` | 取回已排队消息继续编辑 |
| `Alt+V`（Windows） | 从剪贴板粘贴图片 |

## 10. 一次性命令

不需要 TUI 和多轮上下文时继续使用 `run`：

```bat
ateva-agent run "只读概览当前仓库"
ateva-agent agent run automotive-reviewer "审查当前嵌入式 C/C++ 改动"
```

`run` 执行一个任务后退出；`chat` 保持 Pi 原生终端会话，适合日常连续开发。
