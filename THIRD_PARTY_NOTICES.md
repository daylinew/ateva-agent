# Third-Party Notices

ATEVA Agent 包含或依赖第三方开源软件。产品发行、镜像制作和内部再分发时，应连同本文件、ATEVA Agent 的 `LICENSE`，以及实际打包依赖各自的许可证一并保留。

## Pi 0.80.10 与 ATEVA 薄 fork

- Upstream project: Pi
- Upstream version: 0.80.10
- Upstream packages: `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui` 及其传递组件
- Author: Mario Zechner / Earendil Works contributors
- Source: https://github.com/earendil-works/pi
- License: MIT

ATEVA Agent 是基于 Pi 0.80.10 的二次开发。仓库内 `vendor/pi-coding-agent` 是本项目维护的薄 fork，包名保留为 `@earendil-works/pi-coding-agent` 以兼容 TypeScript import，fork 版本标识为 `0.80.10-ateva.1`。根项目通过 `file:vendor/pi-coding-agent` 固定使用该本地版本，而不是在运行时下载或动态替换上游交互包。

ATEVA CLI 直接复用 Pi `AgentSessionRuntime`、`InteractiveMode` 和 `pi-tui`。薄 fork 的修改范围限于 ATEVA 品牌与运行目录，以及面向企业发行的命令/参数裁剪。TUI 运行资源由 ATEVA 构建脚本原样复制到发行包；ATEVA Agent Profile、Subagent、Workflow、受控项目规则和汽车领域策略由本项目的 Runtime/Inline Extension 实现，不属于对 Pi 交互内核的修改。

ATEVA 对 fork 的修改与新增代码仍遵守上游 MIT 许可。使用 ATEVA Agent 不代表 Pi、Mario Zechner、Earendil Works 或其他上游贡献者对本产品进行背书。

Pi 所适用的 MIT 许可文本如下：

```text
MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Windows x64 搜索工具

ATEVA Agent 的 Windows x64 发行物内置以下官方预编译可执行文件，以支持离线使用内置 `grep` 与 `find` 工具：

- ripgrep 15.2.0 (`rg.exe`)
  - Project: https://github.com/BurntSushi/ripgrep
  - Binary source: https://github.com/BurntSushi/ripgrep/releases/tag/15.2.0
  - License: MIT OR Unlicense
  - Original license files: `vendor/tools/win32-x64/licenses/ripgrep`
- fd 10.4.2 (`fd.exe`)
  - Project: https://github.com/sharkdp/fd
  - Binary source: https://github.com/sharkdp/fd/releases/tag/v10.4.2
  - License: MIT OR Apache-2.0
  - Original license files: `vendor/tools/win32-x64/licenses/fd`

具体下载地址、发行归档 SHA-256 和可执行文件 SHA-256 记录在 `vendor/tools/win32-x64/manifest.json`。这些二进制文件未被 ATEVA 修改。

## Hypa command-output reducers

- Upstream project: Hypa
- Source: https://github.com/Hypabolic/Hypa
- Port baseline: `9d33c839776a603b9e1987853ee08b00329f1d73`
- Upstream license: Functional Source License 1.1, ALv2 Future License (`FSL-1.1-ALv2`)
- License terms: https://github.com/Hypabolic/Hypa/blob/9d33c839776a603b9e1987853ee08b00329f1d73/license.md
- Copyright notice: Copyright 2026 Hypabolic

`src/runtime/reducers` 是 Git、dotnet build/test、TypeScript、kubectl、npm/pnpm/yarn 与 generic 输出 reducer 的 TypeScript 行为移植，并包含对应 golden fixtures。ATEVA 不安装或链接 Hypa 包，也不在运行时调用 Hypa。上述移植代码及测试 fixture 的使用和再分发应同时遵守其适用许可；本节只记录技术来源和许可证，不包含其他材料。
## ACP TypeScript SDK

- Package: `@agentclientprotocol/sdk` 1.2.1
- Project: Agent Client Protocol TypeScript SDK
- Source: https://github.com/agentclientprotocol/typescript-sdk
- License: Apache-2.0

发行物应保留该包随附的 Apache 2.0 许可证文本。

## Microsoft Language Server Protocol 库

- Packages: `vscode-jsonrpc` 9.0.1、`vscode-languageserver-protocol` 3.18.2
- Project: VS Code Language Server Node
- Source: https://github.com/microsoft/vscode-languageserver-node
- License: MIT

## Zod

- Package: `zod` 4.4.3
- Source: https://github.com/colinhacks/zod
- License: MIT
## Model Context Protocol TypeScript SDK

- Package: `@modelcontextprotocol/sdk` 1.29.0
- Project: Model Context Protocol TypeScript SDK
- Source: https://github.com/modelcontextprotocol/typescript-sdk
- License: MIT

该 SDK 只在显式启用 ATEVA MCP proxy 时建立 MCP 连接；其传递依赖仍包含在发行物 SBOM 与许可证扫描范围内。

## 其他 npm 依赖

上述协议库、`@earendil-works/pi-ai` 0.80.10 及完整直接/传递依赖由 `package-lock.json` 锁定。构建发布物前，应使用企业批准的 SBOM/许可证扫描工具重新生成组件清单，因为传递依赖会随锁文件更新而变化。本文件不替代各依赖包随附的原始许可证文本。
