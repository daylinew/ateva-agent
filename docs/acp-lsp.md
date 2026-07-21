# ACP 与 LSP 集成

ATEVA Agent 同时实现两种职责不同的协议：

- ACP（Agent Client Protocol）把 ATEVA Agent 暴露给编辑器或其他 Agent 客户端；ATEVA 是 ACP Agent。
- LSP（Language Server Protocol）让 ATEVA Agent 查询 clangd、rust-analyzer、gopls、pyright 等语言服务器；ATEVA 是 LSP Client，不替代编译器或语言服务器。

## ACP v1

启动 stdio 服务：

```powershell
ateva-agent acp
ateva-agent acp --agent reviewer --model provider/model
```

客户端进程配置通常写成：

```json
{
  "command": "ateva-agent",
  "args": ["acp"]
}
```

该进程在 stdin/stdout 上使用 ACP v1 的 NDJSON JSON-RPC 帧。stdout 只用于协议消息，诊断写入 stderr。当前实现支持：

- `initialize`
- `session/new`
- `session/prompt`
- `session/cancel`
- `session/close`
- `session/update` 流式文本、思考提示和工具生命周期
- text、resource link 和内嵌文本资源

`session/new.cwd` 必须是存在的绝对目录。当前不声明 ACP 管理的 MCP Server、additional directories、图片或音频能力；客户端应以 `initialize` 返回的 capability 为准。

官方协议：[Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/overview)。

## LSP 3.18

ATEVA 内置以下服务器描述，但不捆绑对应可执行程序：

| Server ID | 默认命令 | 文件类型 |
|---|---|---|
| `typescript` | `typescript-language-server --stdio` | TS/JS |
| `python` | `pyright-langserver --stdio` | Python |
| `clangd` | `clangd` | C/C++ |
| `rust` | `rust-analyzer` | Rust |
| `go` | `gopls` | Go |

查看配置：

```powershell
ateva-agent lsp list
ateva-agent lsp config
```

用户级配置文件为 `%LOCALAPPDATA%\ATEVA Agent\lsp.json`。同名项覆盖内置描述；新 ID 必须提供 `command`、`extensions` 和 `languageId`：

```json
{
  "servers": {
    "clangd": {
      "command": "C:\\LLVM\\bin\\clangd.exe",
      "args": ["--background-index", "--clang-tidy"]
    },
    "my-language": {
      "command": "C:\\Tools\\my-language-server.exe",
      "args": ["--stdio"],
      "extensions": [".my"],
      "languageId": "my-language",
      "initializationOptions": {}
    },
    "python": {
      "disabled": true
    }
  }
}
```

直接查询：

```powershell
ateva-agent lsp diagnostics .\src\main.cpp
ateva-agent lsp definition .\src\main.cpp --line 42 --character 17
ateva-agent lsp references .\src\main.cpp --line 42 --character 17
ateva-agent lsp hover .\src\main.cpp --line 42 --character 17
```

命令行和 Agent 工具的位置均从 1 开始；发送给 LSP Server 时会转换成协议要求的 0-based 位置。内置 Agent 自动获得只读 `lsp` 工具，首次查询匹配文件时才启动服务器。会话结束会发送 `shutdown`、`exit` 并等待子进程退出。

安全边界：只有用户级 `lsp.json` 会被读取，不会执行仓库内的 LSP 配置。配置中的 `command` 会按当前用户权限启动，因此应把该文件视为可执行配置并限制写权限。查询文件必须位于当前工作区的真实路径内，符号链接越界会被拒绝。

官方协议：[Language Server Protocol 3.18](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.18/specification/)。