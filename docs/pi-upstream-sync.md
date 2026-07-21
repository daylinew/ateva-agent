# Pi 上游同步指南

ATEVA Agent 把 Pi 交互运行时维护为可重放的薄 fork，而不是长期手工复制目录。当前基线是 Pi `0.80.10`。同步状态由以下文件控制：

- `vendor/pi-coding-agent/upstream.json`：上游版本、tag commit、npm 完整性、配套依赖、补丁哈希和维护文件清单；
- `vendor/pi-coding-agent/ateva.patch`：只包含 ATEVA 对 Pi 发布产物的文本差异；
- `scripts/sync-pi-fork.mjs`：获取上游、重放或续接补丁、检查产品边界并原子更新 vendor；
- `scripts/check-pi-fork.mjs`：在日常 `npm run check` 中阻止版本、补丁和产品边界发生漂移。

`PATCHES.md` 记录补丁目的。Agent Profile、Subagent、Workflow、会话中心、上下文治理和企业策略仍放在 ATEVA Runtime/Inline Extension 中，不进入 Pi fork。

## 1. 正常升级

先只预演目标 npm 发布包：

```powershell
npm run pi:sync -- --version 0.80.11
```

预演会在隔离目录中：

1. 下载并校验官方 npm 包；
2. 重放当前 ATEVA patch；
3. 检查被裁剪命令、品牌和严格 `models.json` 白名单；
4. 对所有维护的 JavaScript 文件执行语法检查；
5. 列出 vendor 差异，但不修改项目。

没有冲突后，使用同一目标版本正式更新：

```powershell
npm run pi:update -- --version 0.80.11 --commit <v0.80.11-tag-commit>
npm install
npm run check
```

`pi:update` 等价于带 `--align-companions --apply` 的同步。它会把 ATEVA 直接依赖的 `pi-ai`、`pi-tui` 对齐到目标 coding-agent 的版本范围，并在所有校验通过后原子替换 `vendor/pi-coding-agent`。`npm install` 负责刷新 lockfile 和实际依赖树。

正式升级完成后，`upstream.json` 会记录：

- `baselineVersion`、`baselineCommit`、官方 tarball `baselineIntegrity`；
- coding-agent 声明的 `pi-agent-core`、`pi-ai`、`pi-tui` 配套范围；
- 新基线上的实际 `modifiedFiles`；
- 新生成 patch 的 SHA-256。

## 2. 上游补丁冲突

如果上游修改了 ATEVA 正在维护的同一段代码，同步器不会触碰当前 vendor。它会：

- 在 staging package 中应用所有无冲突 hunk；
- 在冲突文件旁生成 `.rej`；
- 保留 staging 目录并打印路径。

在 staging package 内处理每个 `.rej`，同时确认 ATEVA 的产品约束仍然成立，然后删除所有 `.rej`/`.orig`。不要直接覆盖当前 vendor。

使用已解决目录续接同一目标版本：

```powershell
npm run pi:update -- `
  --version 0.80.11 `
  --commit <v0.80.11-tag-commit> `
  --resolved "C:\path\to\ateva-pi-sync-xxx\package"

npm install
npm run check
```

`--resolved` 会重新下载干净的目标基线，与人工解决目录比较，自动推导新的维护文件清单并生成下一版 patch。它会拒绝：

- 目标版本与 resolved package 不一致；
- 残留 `.rej`/`.orig`；
- 未经审查的文件新增或删除；
- 不支持的维护文件类型；
- 品牌、命令裁剪或模型白名单校验失败。

这样，人工只处理语义冲突；基线、补丁和 vendor 的落盘仍由同一个原子流程完成。

## 3. 使用本地 Pi 仓库

同步器也接受已经构建出 `packages/coding-agent/dist` 的 Pi monorepo 或解包 package：

```powershell
npm run pi:sync -- --source D:\Developer\opensource\pi
```

传入 monorepo 根目录时，会按 `upstream.json.packagePath` 自动定位 package。同步器不会 checkout、reset 或修改 Pi 仓库。

本地源码适合提前兼容尚未发布的 Pi，但正式发布基线优先使用 `--version`，这样 manifest 才能保存 npm tarball 完整性。`--source` 和 `--version` 不能同时使用。

## 4. ATEVA 主动改变维护面

如果 ATEVA 主动修改当前 vendored Pi，先用当前官方基线重新生成并验证 patch：

```powershell
npm run pi:patch -- --baseline C:\path\to\unpacked-pi-package
npm run pi:sync -- --source C:\path\to\unpacked-pi-package
npm run check
```

对于上游升级引起的文件迁移，优先使用上一节的 `--resolved` 流程，它会自动推导迁移后的实际维护文件。不要手工修改 `upstream.json` 或 patch 哈希。

## 5. 日常防漂移检查

```powershell
npm run pi:verify
```

该命令也已经包含在 `npm run check` 中，会检查：

- vendor 版本是否与基线一致；
- patch SHA-256 和 patch 文件集合是否与 manifest 一致；
- 根依赖和 lockfile 是否满足上游 companion ranges；
- vendor 是否残留 source map 或冲突文件；
- `/login`、`/logout`、`/share`、`/changelog`、`--api-key` 是否重新出现；
- 严格 `models.json` 白名单是否仍覆盖当前 Pi 的模型解析与 Provider 组合路径。

## 6. 每次升级的审查重点

- `AgentSessionRuntime`、扩展事件和 `ExtensionUIContext` 是否有破坏性变化；
- `models.json` Schema、模型解析、Provider 组合和刷新路径是否仍经过严格 allowlist；
- 会话 JSONL 格式与 `SessionManager.listAll/open` 是否兼容 ATEVA SessionCatalog；
- tool result、before-tool hooks 和 TUI custom component API 是否影响 reducer、PolicyEngine 或会话中心；
- `pi-agent-core` 是否出现可采用的 AgentHarness 生命周期变化；
- 完整 `npm run check`、真实 TTY 会话恢复和至少一个受控模型调用是否通过。

不要使用“整目录覆盖后修到能编译”的升级策略。同步器的目标是让冲突发生在隔离 staging 中，并把 ATEVA 的维护边界保持为可审计的小补丁。