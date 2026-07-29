# ATEVA Agent 内网 ZIP 发布与更新

Windows x64 ZIP 只包含 ATEVA 构建产物和全部生产依赖。Node.js、Git for Windows 和 Git Bash 由员工电脑预装，不进入发布包；员工电脑安装和启动 ATEVA 时不执行 npm，也不需要 WSL。

只有目标项目本身必须在 Linux 下构建时，才需要 WSL、Linux 容器或远程 Linux 构建机。

## 员工电脑前置条件

- Windows x64。
- Node.js `22.19.0` 或更高版本。
- Git for Windows，并包含 Git Bash。
- 能访问公司的内网 GitLab 和 LLM API。

ATEVA 启动器会检查这些依赖。缺失时会停止启动，并提示 Node.js 或 Git for Windows 的下载地址。公司如有统一软件中心，应在员工安装说明中优先提供内部地址。

## 发布物

```text
ateva-agent-<version>-win-x64.zip
ateva-agent-<version>-win-x64.zip.sha256
ateva-agent-<version>-win-x64.manifest.json
```

ZIP 布局：

```text
ateva-agent-<version>-win-x64/
├─ ateva-agent.cmd
├─ ateva-agent.ps1
├─ install-user.ps1
├─ release-info.json
├─ launcher/
└─ payload/
   ├─ update-source.json     # 正式 CI 构建时写入稳定更新地址
   └─ app/                   # ATEVA dist、pi-runtime 和生产 node_modules
```

ZIP 不包含 `node.exe`、`npm`、`git.exe`、`bash.exe` 或 PortableGit。

## 正式构建

Windows GitLab Runner 应预装 Node.js `22.19.0+`、npm 和 Git for Windows：

```powershell
npm ci --ignore-scripts --no-audit --no-fund

powershell -NoProfile -ExecutionPolicy Bypass `
  -File .\scripts\build-portable.ps1 `
  -Channel stable `
  -OutputDirectory artifacts `
  -PackageBaseUrl "https://gitlab.example/api/v4/projects/42/packages/generic/ateva-agent" `
  -UpdateManifestUrl "https://gitlab.example/api/v4/projects/42/releases/permalink/latest/downloads/ateva-agent/windows-x64/manifest.json"
```

构建脚本会：

1. 校验工作树、Git 标签和 `package.json` 版本。
2. 执行完整的 `npm run check`。
3. 在临时目录安装生产依赖。
4. 将 npm 创建的本地依赖 Junction 物化成真实目录。
5. 生成 ZIP、SHA-256 和机器可读 manifest。
6. 解压 ZIP，再次执行 CLI 与 `ateva-agent doctor`。

工作树必须干净；稳定版标签 `vX.Y.Z` 必须与 `package.json` 版本一致。

## 本地烟雾测试

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File .\scripts\build-portable.ps1 `
  -AllowDirty `
  -SkipCheck `
  -OutputDirectory .tmp\portable-output
```

`-SkipCheck` 仍执行 TypeScript 构建，只跳过完整测试套件。正式标签流水线不要传这个参数。

## 员工安装

员工首次拿到 ZIP 后解压并执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-user.ps1
ateva-agent doctor
```

默认安装目录：

```text
%LOCALAPPDATA%\ATEVA Agent\
├─ bin\
│  ├─ ateva-agent.cmd
│  ├─ ateva-agent.ps1
│  └─ ateva-agent-rollback.ps1
├─ current.txt
├─ previous.txt
└─ versions\
   ├─ 0.1.0\
   └─ 0.2.0\
```

安装新版本时先复制到新的版本目录并执行 smoke test，成功后才切换 `current.txt`。旧版本保留，可执行以下命令回滚：

```powershell
ateva-agent-rollback.ps1
```

也可以不安装，直接从解压目录执行 `.\ateva-agent.cmd`；但版本化安装更适合自动更新和回滚。

## GitLab 发布

参考 `examples/gitlab/portable-release.gitlab-ci.yml`。稳定版标签流水线会：

1. 构建 ZIP、SHA-256 和 manifest。
2. 上传到 GitLab Generic Package Registry 的不可变版本目录。
3. 创建 GitLab Release，并给 manifest 设置固定的 direct asset path。
4. 让员工端始终通过 `releases/permalink/latest/.../manifest.json` 查询最新稳定版。

CI 示例只接受 `vX.Y.Z` 稳定版标签，避免预发布版本被 GitLab 的 latest release 永久链接选中。beta 通道应使用独立项目或独立的固定 manifest 地址。

GitLab Self-Managed 需支持 latest release asset permalink（GitLab 15.4 或更高版本）。更早的 GitLab 可以让运维把同一个 manifest 同步到任意固定的内网 HTTPS 地址。

## 更新与自动更新

手工检查和安装：

```powershell
ateva-agent update check
ateva-agent update install --yes
```

更新器下载 ZIP 后先核对 manifest 中的文件长度和 SHA-256，再解压、执行安装 smoke test，最后原子切换 `current.txt`。当前正在运行的会话不受影响；下一次启动使用新版本。

如果 GitLab 发布项目允许匿名内网读取，无需额外配置。私有项目需要向员工提供仅有读取权限的 GitLab token，并配置为用户或计算机环境变量：

```powershell
[Environment]::SetEnvironmentVariable(
  "ATEVA_UPDATE_TOKEN",
  "<由公司安全流程下发的只读 token>",
  "User"
)
```

不要把 token 写入 ZIP、仓库或 CI 日志。内网 GitLab 使用私有 CA 时，应按公司证书规范配置 Node.js 信任链，例如由 IT 统一设置 `NODE_EXTRA_CA_CERTS`。

完全自动安装建议由 IT 使用组策略、软件中心或 Windows 计划任务，每天运行：

```text
%LOCALAPPDATA%\ATEVA Agent\bin\ateva-agent.cmd update install --yes
```

计划任务应以员工本人身份运行。失败时保留当前版本并返回非零退出码，便于企业终端管理平台采集；不建议在每次交互式启动时强制更新。
