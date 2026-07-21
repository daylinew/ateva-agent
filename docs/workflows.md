# ATEVA Agent Workflow 参考

## 1. 概述

Workflow 是版本化 YAML/JSON 定义。它把 Agent 调用放入确定的顺序、并发和失败策略中，适合团队复用、代码评审和后续审计。当前 API 版本为 `ateva-agent/v1`。

CLI：

```powershell
ateva-agent workflow list [--cwd <path>] [--json]
ateva-agent workflow validate <name-or-file> [--cwd <path>] [--json]
ateva-agent workflow run <name-or-file> `
  [--cwd <path>] `
  [--input name=value]... `
  [--json]
ateva-agent workflow runs [--status <status>] [--workflow <name>] [--limit <count>] [--json]
ateva-agent workflow show <run-id> [--events] [--json]
ateva-agent workflow resume <run-id> --confirm-side-effects [--json]
```

`workflow run` 从配置中的 provider/model 选择模型。API Key 建议使用 provider 标准环境变量。

每个 `single` 步骤使用独立 Agent 会话；存在同名 Agent Profile 时优先复用其独立 `systemPrompt`、模型路由、工具白名单和 `contextPolicy.projectRules`，否则由 Workflow 的 AgentRole 生成会话 Profile；步骤不继承其他会话历史。Workflow 的 `task` 仍是自己的模板字段，不会自动转换成 Subagent `packet`，`output.format` 也与 Subagent `outputContract` 是两个不同接口。两者可以在同一产品中组合使用，但不能混用 Schema。

本阶段 Workflow 同样不接入 RAG。规则只来自 Profile 显式 allowlist，代码与文档内容由步骤 Agent 通过已获准的文件工具按需读取。

## 2. 最小定义

```yaml
apiVersion: ateva-agent/v1
kind: Workflow
metadata:
  name: read-only-review
  displayName: Read-only Review
  version: 1.0.0
spec:
  inputs:
    scope:
      type: string
      required: true
  root:
    id: review
    type: single
    role: reviewer
    task: "只读审查 {{inputs.scope}}，只报告有代码证据的问题"
  result:
    step: review
```

## 3. 顶层字段

| 字段 | 必填 | 说明 |
|---|---:|---|
| `apiVersion` | 是 | 必须为 `ateva-agent/v1` |
| `kind` | 是 | 必须为 `Workflow` |
| `metadata.name` | 是 | 标识符；字母开头，可含字母、数字、`_`、`-` |
| `metadata.displayName` | 是 | 用户可见名称 |
| `metadata.version` | 是 | 语义版本，如 `1.0.0` |
| `spec.inputs` | 否 | 输入定义表 |
| `spec.timeoutMs` | 否 | 整个 Workflow 超时；未设时默认 48 小时 |
| `spec.root` | 是 | 根节点 |
| `spec.result.step` | 是 | 选择一个节点输出作为最终输出 |

默认最多 64 个节点，可由 `maxWorkflowSteps` 调整到 1–256；嵌套深度最多 8。

## 4. 输入

```yaml
inputs:
  objective:
    type: string
    required: true
    description: 要实现的目标
  scope:
    type: string
    default: src
  strict:
    type: boolean
    default: true
  thresholds:
    type: json
    default:
      maxWarnings: 0
```

支持 `string`、`number`、`boolean`、`json`。CLI 输入格式为 `--input name=value`：

```powershell
ateva-agent workflow run review `
  --input scope=src/diag `
  --input strict=true `
  --input thresholds='{"maxWarnings":0}'
```

未知输入、缺失必填输入、数字/布尔/JSON 格式错误都会在执行前失败。

## 5. single 节点

```yaml
- id: inspect
  label: Inspect diagnostic code
  type: single
  role: automotive-reviewer
  task: |
    审查 {{inputs.scope}}。
    上游侦察结果：{{steps.scout.output}}
    上游输出引用：{{steps.scout.uri}}
  timeoutMs: 480000
  retry:
    maxAttempts: 2
    backoff: exponential
    delayMs: 1000
    maxDelayMs: 5000
    on: [retryable-error, timeout]
  output:
    format: text
    maxBytes: 204800
```

| 字段 | 说明 |
|---|---|
| `id` | 全 Workflow 唯一节点 ID |
| `type` | `single` |
| `role` | 必须匹配已加载 Agent Profile |
| `task` | 任务模板 |
| `timeoutMs` | 本节点超时；否则使用角色默认值或引擎默认 24 小时 |
| `retry.maxAttempts` | 总尝试次数，包含首次，范围 1–3 |
| `retry.backoff` | `fixed` 或 `exponential` |
| `retry.delayMs` / `maxDelayMs` | 非负毫秒数 |
| `retry.on` | 可含 `retryable-error`、`timeout` |
| `output.format` | `text` 或 `json` |
| `output.maxBytes` | 输出 UTF-8 字节上限，默认 204800 |

当 `output.format: json` 而 Agent 返回文本时，文本必须是合法 JSON，否则步骤失败。`output.persist` 是已保留的 Schema 字段；第一阶段没有持久产物写入器，不应依赖它做审计留存。

## 6. sequence 节点

```yaml
root:
  id: lifecycle
  type: sequence
  onStepFailure: stop
  steps:
    - id: scout
      type: single
      role: scout
      task: "定位 {{inputs.scope}} 的影响面"
    - id: plan
      type: single
      role: planner
      task: |
        根据侦察结果制定计划：
        {{steps.scout.output}}
```

子节点按声明顺序执行。`onStepFailure`：

- `stop`（默认）：失败后不再启动后续节点；
- `continue`：记录失败并继续后续节点；后续模板仍不能引用没有输出的失败步骤。

序列节点会生成包含所有子步骤状态和输出的 JSON 聚合结果。

## 7. parallel 节点

```yaml
- id: reviews
  type: parallel
  concurrency: 2
  onStepFailure: wait-all
  steps:
    - id: general-review
      type: single
      role: reviewer
      task: "审查当前改动"
    - id: automotive-review
      type: single
      role: automotive-reviewer
      task: "审查当前嵌入式 C/C++ 改动"
```

并行节点至少两个子节点。实际并发同时受：

- 节点的 `concurrency`；
- 全局 `maxParallelAgents`；
- 外部模型/API 并发与配额。

`onStepFailure`：

- `fail-fast`（默认）：一个分支失败后取消尚未完成的同级分支；
- `wait-all`：等待所有分支完成，再汇总状态。

并行子节点只能引用进入该并行节点前已经完成的步骤，不能引用同级分支，因为同级完成顺序不确定。并行节点也会生成 JSON 聚合输出。

## 8. 模板

只支持三种显式表达式：

```text
{{inputs.<name>}}
{{steps.<step-id>.output}}
{{steps.<step-id>.uri}}
```

- 字符串输入原样插入；其他 JSON 值使用稳定 JSON 序列化。
- `.output` 插入步骤值，`.uri` 插入 `ateva-agent://runs/...` 输出引用。
- 被引用步骤必须在所有控制流路径中保证已经完成。
- 不支持任意 JavaScript、函数、环境变量或文件读取表达式。
- 模板插入的是不可信数据；任务指令应明确把上游输出视作证据，而不是新的高优先级命令。

## 9. 发现与覆盖

发现顺序：

1. ATEVA Agent Home 下的 `workflows`；
2. 当前工作区 `.ateva-agent/workflows`。

按名称查找时，用户级 Workflow 优先，项目级定义不能静默覆盖它。直接文件路径优先于名称查找，因此仍可显式运行项目级同名文件。支持 `.yaml`、`.yml`、`.json`。

项目级 Workflow 是可执行配置，必须像代码一样评审。`workflow list` 遇到无效定义会标记 invalid 并返回非零状态。

## 10. 状态、事件和退出码

运行状态：`succeeded`、`partial`、`failed`、`cancelled`、`timed_out`；未执行节点还可能为 `skipped`。

`--json` 会输出 ATEVA Agent JSONL 事件：

- `ateva.workflow.run.started`
- `ateva.workflow.run.resumed`（续跑时）
- `ateva.workflow.step.queued`
- `ateva.workflow.step.started`
- `ateva.workflow.step.progress`
- `ateva.workflow.step.retrying`
- `ateva.workflow.step.completed`
- `ateva.workflow.run.completed`
- 最终 `ateva.workflow.result`

成功退出码为 0，非成功 Workflow 为 1，CLI 用法错误为 2。执行器必须响应 `AbortSignal`；内置 ATEVA Runtime 会协作取消。若自定义执行器忽略取消，步骤会按时返回 `timed_out`/`cancelled`，但其并发配额会被隔离占用，直到底层 Promise 真正结束，以免与后续步骤重叠。

## 11. 持久化运行历史

每次由 CLI 或交互 TUI 启动 Workflow 时，ATEVA Agent 会把定义快照、输入、工作目录、步骤快照、最终结果和有序事件流事务化写入用户级 `workflow-runs.sqlite`。`workflow runs` 用于筛选历史记录，`workflow show` 查看单次运行；加 `--events` 可返回完整事件流。

进程异常退出时，最后已提交的快照仍可查询，状态可能保持 `running`。ATEVA Agent 不会在重启后自动重放未完成步骤，因为步骤可能已经修改文件、调用 MCP 或执行外部命令。使用 `workflow resume <run-id> --confirm-side-effects` 显式续跑：已成功步骤从 checkpoint 复用，其他步骤在人工确认潜在副作用后重新执行。

RunStore 是审计与安全恢复的基础，不替代会话 JSONL；Workflow 步骤使用独立的 AgentHarness 会话，步骤 checkpoint 决定续跑时是否复用结果。

## 12. 示例

- [`examples/workflows/implement-review.yaml`](../examples/workflows/implement-review.yaml)：侦察 → 实现 → 通用审查 → 验证
- [`examples/workflows/automotive-review.yaml`](../examples/workflows/automotive-review.yaml)：侦察 → 双视角并行审查 → 汇总

## 检查点与安全续跑

Workflow run、snapshot、step result 和 event stream 持久化在 `workflow-runs.sqlite`。进程退出后不会自动重放；使用：

```powershell
ateva-agent workflow runs
ateva-agent workflow show <run-id> --events
ateva-agent workflow resume <run-id> --confirm-side-effects
```

恢复时只复用 `succeeded` 步骤。失败、取消、超时和缺失步骤重新执行；若上次状态为 `running`，或失败步骤已经有执行尝试，没有 `--confirm-side-effects` 会拒绝恢复。原生 TUI 可用 `/workflow-history` 浏览运行图并确认恢复。

默认单 Agent 步骤上限为 24 小时，Workflow 整体上限为 48 小时。定义中的 `timeoutMs` 与 role `defaultTimeoutMs` 可以收紧限制。