# ATEVA Agent Subagent 指南

## 1. 何时使用

Subagent 用于把主 Agent 上下文中的一个边界清晰任务交给专用角色。适合：

- 让 `scout` 只读定位代码，再把结论交给 `planner`；
- 让通用 `reviewer` 与 `automotive-reviewer` 并行从不同视角审查；
- 让 `worker` 实现后，再让 `verifier` 运行最小验证；
- 把大仓库按互不依赖的模块拆分侦察。

如果步骤需要固定执行顺序、输入模板、重试和失败策略，应使用 Workflow。Workflow 与 Subagent 共用 Agent Profile、模型路由和受控项目规则，但 Workflow 仍由自己的 YAML/JSON Schema 确定执行图。

## 2. 子 Agent 最终上下文

当前实现的上下文由以下几部分组成：

```text
子 Agent 独立 System Prompt
+ 工作区范围内自动发现的 AGENTS.md
+ 自动发现的用户级/项目级 Skill 清单
+ Agent Profile 显式允许的项目规则
+ 主 Agent 下发的结构化任务包
+ 子 Agent 按任务通过文件工具读取的仓库内容
+ 输出契约
```

- `spec.systemPrompt` 来自目标 Agent Profile，不继承主 Agent 的 System Prompt。
- 子会话是独立、非持久会话，不继承父会话历史。
- 工作区及子任务目录继承链中的 `AGENTS.md` 会自动进入 System Prompt；`CLAUDE.md` 不会自动加载。
- 用户级 `runtime/skills`、项目级 `.ateva-agent/skills` 和 `.agents/skills` 中的 Skill 会自动发现；匹配任务时由 Agent 使用 `read` 加载完整 `SKILL.md`。
- `spec.contextPolicy.projectRules` 是额外项目共享规则的显式 allowlist。
- `packet.contextRefs` 只提供文件、符号、Workflow 输出或备注的定位线索，不会自动读取内容。
- 本阶段没有 RAG、向量数据库、Embedding 索引或外部知识库检索。知识获取仅来自子 Agent 已获准的 `read`、`grep`、`find`、`ls` 等文件工具和任务包中的上下文线索。
- `outputContract` 决定结果是普通文本，还是必须通过校验的 JSON 对象。

## 3. 运行边界

- `cwd` 只能是父工作区或其子目录。
- 子会话不会获得 `subagent` 自定义工具，防止递归扩散。
- 单任务默认超时 900000 ms；任务可覆盖，范围 1–86400000 ms。预算从任务入队开始计算，包含等待并发槽位和实际执行时间；排队期间耗尽预算会直接返回 `timed_out`。
- `parallel` 最多 8 个任务；默认并发 4，由 `maxParallelAgents` 在 1–8 内控制。
- `chain` 最多 64 个任务，任一步失败后停止。
- 父任务取消会传递到正在运行的子任务。
- 同一 `SubagentOrchestrator` 的物理并发配额由 `single`、`parallel`、`chain` 及重叠调用共同使用；超时调用只有在底层真正结束后才释放槽位。
- 自定义 `SubagentInvoker` 必须响应 `AbortSignal`。若忽略取消，逻辑结果仍可超时返回，但调用会继续占用物理槽位。

这些边界不等同于 OS 沙箱；子 Agent 工具仍按 ATEVA Agent 进程用户权限运行。

## 4. 结构化任务包

推荐使用 `packet` 传递可审计的任务边界：

```json
{
  "agent": "automotive-reviewer",
  "packet": {
    "objective": "审查 UDS 0x22 DID 读取路径中的边界检查和并发风险",
    "scope": {
      "paths": ["src/diag", "test/diag"],
      "symbols": ["Diag_ReadDid", "DidDispatcher"]
    },
    "constraints": [
      "只读分析，不修改文件",
      "结论必须回到代码或测试证据"
    ],
    "contextRefs": [
      { "kind": "file", "value": "docs/diagnostics/uds.md" },
      { "kind": "symbol", "value": "Diag_ReadDid" },
      { "kind": "note", "value": "重点关注长度、端序、会话状态和共享缓冲区" }
    ],
    "acceptanceCriteria": [
      "每项问题包含严重度、文件位置、证据、影响和最小修复建议",
      "无证据时明确报告未发现可确认缺陷"
    ]
  },
  "outputContract": { "format": "text" },
  "cwd": "ecu-app",
  "timeoutMs": 480000
}
```

`packet` 字段：

| 字段 | 必填 | 含义 |
|---|---:|---|
| `objective` | 是 | 单一、可验证的任务目标 |
| `scope.paths` | 否 | 建议关注的项目相对路径 |
| `scope.symbols` | 否 | 建议关注的函数、类型或配置符号 |
| `constraints` | 否 | 只读、工具、范围或行为约束 |
| `contextRefs` | 否 | 定位线索；`kind` 为 `file`、`symbol`、`workflow-output` 或 `note`，内容在 `value` 中 |
| `acceptanceCriteria` | 否 | 任务完成和结果验收条件 |

任务包总大小最多 64 KiB；`objective` 最多 16 KiB。各列表最多 32 项，每项最多 4 KiB。`scope` 至少包含 `paths` 或 `symbols` 之一。

为兼容已有调用，仍可使用 `task` 字符串：

```json
{
  "agent": "scout",
  "task": "只读定位 UDS ReadDataByIdentifier 的入口、调用链和相关测试"
}
```

运行时会把它归一化为 `{ "objective": "..." }`，并默认使用文本输出契约。单个任务必须在 `task` 与 `packet` 中二选一，不能同时提供。新集成应优先使用 `packet`。

## 5. 输出契约

### 5.1 文本结果

```json
{
  "outputContract": { "format": "text" }
}
```

省略 `outputContract` 时也默认为 `text`。结果放在 `output` 中，不生成 `structuredOutput`。

### 5.2 JSON 结果

```json
{
  "outputContract": {
    "format": "json",
    "required": ["summary", "findings", "needsHumanReview"],
    "properties": {
      "summary": { "type": "string" },
      "findings": { "type": "array" },
      "needsHumanReview": { "type": "boolean" },
      "findingCount": { "type": "integer" }
    },
    "additionalProperties": false
  }
}
```

JSON 契约支持七种顶层字段类型：`string`、`number`、`integer`、`boolean`、`object`、`array`、`null`。`number` 必须是有限值，`integer` 必须位于 JavaScript 安全整数范围内。`required` 中的字段必须同时在 `properties` 中定义；最多定义 32 个属性。`additionalProperties` 只有显式设为 `true` 才允许未声明字段，省略时按 `false` 处理。

校验规则是：Agent 的完整输出必须能直接解析为一个 JSON 对象。Markdown 代码围栏、JSON 前后的说明文字、多个 JSON 值、缺少必填字段、字段类型错误或额外字段都会使该子任务变为 `failed`，错误写入 `error`。校验成功后，解析后的对象同时写入 `structuredOutput`，原始字符串仍保留在 `output`。

当前契约只校验顶层字段类型，不等同于任意 JSON Schema，也不递归校验数组元素或嵌套对象。需要更细语义约束时，应把要求写入 `acceptanceCriteria`，并由调用方继续验证。

## 6. 编排模式

### 6.1 single

适合边界清晰、只需要一个角色的任务：

```json
{
  "agent": "scout",
  "packet": {
    "objective": "定位 UDS 0x22 的入口和调用链",
    "constraints": ["只读"]
  }
}
```

### 6.2 parallel

只并行彼此独立的任务。两个会写同一工作区的 Agent 不应并行。结果数组稳定保持输入顺序，即使完成顺序不同。

```json
{
  "tasks": [
    {
      "agent": "reviewer",
      "packet": {
        "objective": "审查当前改动的正确性、回归风险和测试缺口",
        "constraints": ["只读", "只报告有证据的问题"]
      }
    },
    {
      "agent": "automotive-reviewer",
      "packet": {
        "objective": "检查当前 C/C++ 改动的 UB、转换、并发、RTOS 和诊断风险",
        "constraints": ["只读"]
      }
    }
  ]
}
```

### 6.3 chain

`{previous}` 可出现在任务包的字符串字段中，执行前会被紧邻前一步的完整输出替换。若不写占位符，后一步不会自动看到前一步结果。任一步不是 `succeeded` 时，链立即停止。

```json
{
  "chain": [
    {
      "agent": "scout",
      "packet": {
        "objective": "定位需求涉及的文件、符号、测试与风险",
        "constraints": ["只读"]
      },
      "outputContract": { "format": "text" }
    },
    {
      "agent": "planner",
      "packet": {
        "objective": "根据侦察证据制定最小实现计划",
        "contextRefs": [
          { "kind": "workflow-output", "value": "{previous}" }
        ],
        "acceptanceCriteria": ["计划包含文件、符号、验证步骤和未决问题"]
      }
    }
  ]
}
```

## 7. 结果、状态与进度

每个任务结果包含：

| 字段 | 含义 |
|---|---|
| `index` | 输入顺序索引，从 0 开始 |
| `agent` / `task` | 实际角色与归一化后的目标文本 |
| `packet` | 实际执行的结构化任务包；chain 中已完成 `{previous}` 替换 |
| `outputContract` | 实际生效的输出契约 |
| `status` | `succeeded`、`failed`、`aborted` 或 `timed_out` |
| `output` | Agent 原始最终输出 |
| `structuredOutput` | 通过 JSON 契约后解析出的对象；文本任务没有此字段 |
| `startedAt` / `finishedAt` / `durationMs` | 时间信息 |
| `sessionId` | 子会话 ID（成功创建时） |
| `error` | 调用失败、取消、超时或输出契约失败信息 |

进度事件有 `subagent.started`、`subagent.delta`、`subagent.completed`。这些是内核事件；主 CLI 将可见模型文本转换为 ATEVA Agent 输出。

## 8. 独立模型、System Prompt 与受控项目规则

每次调用 Subagent 时，ATEVA Agent 先加载目标 Agent Profile，再决定模型路由：

| Profile 配置 | 子会话使用的模型 |
|---|---|
| `spec.model` 为完整的 `provider/model-id` | 使用该 Profile 的独立模型 |
| 省略 `spec.model` | 继承主会话当前 provider/model |

独立模型 Profile 不随主会话的 `/model` 切换而改变；继承型 Profile 会在下一次调用时使用主会话的新模型。Workflow 引用 Profile 时遵循相同优先级。

ATEVA Runtime 自动发现工作区范围内的 `AGENTS.md`，并自动登记用户级和项目级 Skill；`CLAUDE.md`、外部 Extension、Prompt Template 和 Theme 仍保持关闭。
`contextPolicy.projectRules` 用于在自动 `AGENTS.md` 之外显式加入其他共享规则文件。

```yaml
apiVersion: ateva-agent/v1
kind: AgentProfile
metadata:
  name: ecu-reviewer
  displayName: ECU Reviewer
spec:
  description: 只读审查嵌入式汽车软件缺陷、回归风险和验证缺口
  model: ateva-local/qwen2.5-coder-32b-instruct
  systemPrompt: |
    你是 ATEVA Agent 的嵌入式汽车代码审查 Subagent。
    只报告有代码证据的问题；不要修改文件，也不要声称输出证明标准符合性。
  contextPolicy:
    projectRules:
      - rules/common-engineering.md
      - rules/automotive-review.md
  tools: [read, grep, find, ls]
  thinkingLevel: high
  timeoutMs: 420000
```

`projectRules` 相对运行时的 `contextRoot` 解析。Subagent 的 `contextRoot` 是父工作区，而不是可选的子任务 `cwd`，因此可共享工作区根目录下受控规则，同时不能越过父工作区。约束如下：

- 最多 16 个文件；单文件最多 64 KiB，总计最多 256 KiB；
- 必须是存在的普通 UTF-8 文件；
- 拒绝绝对路径、`..` 父目录穿越，以及通过符号链接或 junction 跳出 `contextRoot`；
- 缺失、无法读取或越界的规则文件会使会话创建失败，不会静默忽略。

`projectRules` 会直接进入模型上下文，仍应像 Prompt 一样评审和控制敏感信息。它是受控共享规则机制，不是 RAG。

完整示例见 [`examples/agents/automotive-reviewer.yaml`](../examples/agents/automotive-reviewer.yaml)。项目级 Profile 只有在 `allowProjectAgents: true` 时加载，且不能覆盖内置或已加载的同名 ID。

## 9. 角色选择

| 任务 | 首选角色 |
|---|---|
| 查找入口、引用和影响面 | `scout` |
| 制定实施方案 | `planner` |
| 独立实现一个明确改动 | `worker` |
| 通用 Diff/代码审查 | `reviewer` |
| 嵌入式汽车专项审查 | `automotive-reviewer` |
| 运行构建和测试 | `verifier` |

主 `coder` 负责综合与交互，不建议把所有子任务都委托给另一个 `coder`。
