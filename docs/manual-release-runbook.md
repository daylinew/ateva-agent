# ATEVA Agent 手动打包与 GitLab 发布运行手册

本手册用于在不使用 GitLab CI、GitLab Runner 的情况下，由开发者或后续 Agent 在 Windows 电脑上完成 ATEVA Agent 的正式发布。

正式发布物是包含 ATEVA Agent 和全部生产依赖的 Windows x64 ZIP。ZIP 不包含 Node.js、Git、Git Bash，也不依赖 WSL。员工电脑需自行安装 Node.js `22.19.0+` 和 Git for Windows（含 Git Bash）。

## Agent 执行约定

后续 Agent 收到“发布 ATEVA 新版本”任务时，应先完整阅读本手册和 [portable-distribution.md](portable-distribution.md)，然后在仓库根目录执行。

- 默认发布分支为 `develop`。
- 默认只增加补丁版本，例如 `0.1.1` 升级为 `0.1.2`；用户指定版本时以用户要求为准。
- 不创建或启用 GitLab Runner，不添加 `.gitlab-ci.yml`。
- 不复用、移动、删除或强制覆盖已经存在的 Git 标签、Package 版本或 Release。
- 正式构建不得使用 `-AllowDirty` 或 `-SkipCheck`。
- 不打包 Node.js、Git、Git Bash、PortableGit 或 WSL。
- 不覆盖用户已有的无关修改。发现不属于本次发布的工作树改动时，停止并向用户说明。
- 发布令牌不得写入仓库、脚本、命令日志、ZIP 或对话。只能读取环境变量，并且不得输出令牌值。
- 除创建 GitLab API Token 或补充权限外，Agent 应自行完成检查、打包、提交、打标签、上传、创建 Release 和验证。
- 任一步骤失败都必须停止，保留错误证据；不能跳过检查继续发布。

## 固定发布参数

| 参数 | 值 |
|---|---|
| GitLab | `http://192.168.8.160` |
| 项目 | `atechai/localagent-tools/ateva-agent` |
| 分支 | `develop` |
| Generic Package 名称 | `ateva-agent` |
| 平台 | `win-x64` |
| 通道 | `stable` |
| 发布令牌环境变量 | `ATEVA_GITLAB_PUBLISH_TOKEN` |
| 员工只读更新令牌环境变量 | `ATEVA_UPDATE_TOKEN` |

固定的最新版本清单地址：

```text
http://192.168.8.160/api/v4/projects/atechai%2Flocalagent-tools%2Fateva-agent/releases/permalink/latest/downloads/ateva-agent/windows-x64/manifest.json
```

每个 Release 必须提供以下三个固定 direct asset path：

```text
/ateva-agent/windows-x64/package.zip
/ateva-agent/windows-x64/package.zip.sha256
/ateva-agent/windows-x64/manifest.json
```

## 一、发布前检查

从仓库根目录执行：

```powershell
git status --short --branch
git fetch origin --tags
git branch --show-current
git log -1 --oneline
git rev-list --left-right --count origin/develop...develop
node --version
npm --version
git --version
pwsh --version
```

必须同时满足：

1. 当前分支为 `develop`。
2. 工作树没有无关修改。
3. 本地分支没有落后或分叉于 `origin/develop`。如果远端领先或发生分叉，不得擅自强制推送。
4. Node.js 为 Windows x64，版本不低于 `22.19.0`。
5. Git for Windows 和 Git Bash 可执行。
6. 计划发布的版本号和 `v<版本号>` 标签尚未存在。

检查版本和标签：

```powershell
$CurrentVersion = (Get-Content .\package.json -Raw | ConvertFrom-Json).version
$CurrentVersion
git tag --list "v$CurrentVersion"
```

如果当前版本已经发布，必须选择更高的新版本，通常增加补丁号。不得重新发布相同版本。

## 二、更新版本号

假设新版本为 `0.1.2`：

```powershell
$Version = "0.1.2"
npm version $Version --no-git-tag-version
```

上面的命令会同步更新 `package.json` 和 `package-lock.json`。随后还必须把以下文件更新为相同版本：

- `pi-runtime/package.json`
- `src/brand.ts`
- 测试中对 CLI 版本、品牌版本或 manifest 版本的固定断言

先查找旧版本，不要依赖一份长期不变的测试文件列表：

```powershell
$OldVersion = $CurrentVersion
rg -n --fixed-strings $OldVersion package.json package-lock.json pi-runtime src test
```

修改后核对所有正式版本来源：

```powershell
rg -n '"version":|version:' package.json package-lock.json pi-runtime\package.json src\brand.ts
rg -n --fixed-strings $OldVersion pi-runtime src test
```

第二条命令只允许命中与发布无关的历史测试数据；所有代表当前产品版本的断言都必须改成 `$Version`。

## 三、安装依赖并执行完整检查

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run check
```

必须全部通过：

- Pi fork 校验
- TypeScript 类型检查
- 全部测试
- TypeScript 正式构建

检查改动：

```powershell
git diff --check
git diff --stat
git diff
git status --short
```

只提交本次发布的版本变更：

```powershell
git add package.json package-lock.json pi-runtime/package.json src/brand.ts test
git commit -m "chore: release $Version"
git status --short --branch
```

如果某次发布还包含其他已经完成评审的功能提交，不要把它们重新压入版本提交；版本提交只负责发布版本同步。

## 四、生成正式 Windows ZIP

使用版本独立的输出目录，避免混入旧版本文件：

```powershell
$GitLab = "http://192.168.8.160"
$ProjectPath = [Uri]::EscapeDataString("atechai/localagent-tools/ateva-agent")
$PackageBaseUrl = "$GitLab/api/v4/projects/$ProjectPath/packages/generic/ateva-agent"
$UpdateManifestUrl = "$GitLab/api/v4/projects/$ProjectPath/releases/permalink/latest/downloads/ateva-agent/windows-x64/manifest.json"
$ReleaseDirectory = ".tmp\manual-release\$Version"

pwsh -NoProfile -ExecutionPolicy Bypass `
  -File .\scripts\build-portable.ps1 `
  -Channel stable `
  -OutputDirectory $ReleaseDirectory `
  -PackageBaseUrl $PackageBaseUrl `
  -UpdateManifestUrl $UpdateManifestUrl
```

正式命令不得添加：

```text
-AllowDirty
-SkipCheck
```

构建脚本会再次执行完整检查，并完成生产依赖安装、ZIP 生成、SHA-256 计算、解压后 CLI 检查和 `doctor` 检查。

应生成三个文件：

```text
ateva-agent-<version>-win-x64.zip
ateva-agent-<version>-win-x64.zip.sha256
ateva-agent-<version>-win-x64.manifest.json
```

## 五、验证本地发布物

```powershell
$ReleaseRoot = (Resolve-Path $ReleaseDirectory).Path
$ZipName = "ateva-agent-$Version-win-x64.zip"
$ChecksumName = "$ZipName.sha256"
$ManifestName = "ateva-agent-$Version-win-x64.manifest.json"

$ZipPath = Join-Path $ReleaseRoot $ZipName
$ChecksumPath = Join-Path $ReleaseRoot $ChecksumName
$ManifestPath = Join-Path $ReleaseRoot $ManifestName

Get-Item $ZipPath, $ChecksumPath, $ManifestPath |
  Select-Object Name, Length, LastWriteTime

$LocalSha = (Get-FileHash $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$ChecksumText = (Get-Content $ChecksumPath -Raw).Trim()
$Manifest = Get-Content $ManifestPath -Raw | ConvertFrom-Json

if (-not $ChecksumText.StartsWith($LocalSha)) {
  throw "SHA256 文件与 ZIP 不匹配"
}
if ($Manifest.version -ne $Version) {
  throw "manifest 版本与计划发布版本不匹配"
}
if ($Manifest.archive.sha256 -ne $LocalSha) {
  throw "manifest SHA256 与 ZIP 不匹配"
}
if ([int64]$Manifest.archive.size -ne (Get-Item $ZipPath).Length) {
  throw "manifest 文件大小与 ZIP 不匹配"
}
if ($Manifest.gitCommit -ne (git rev-parse HEAD).Trim()) {
  throw "manifest Git 提交与当前提交不匹配"
}
```

检查 ZIP 没有携带用户自行安装的软件：

```powershell
$ForbiddenEntries = tar -tf $ZipPath |
  Select-String -Pattern '(^|/)(node\.exe|git\.exe|bash\.exe)$|PortableGit'

if ($ForbiddenEntries) {
  $ForbiddenEntries
  throw "ZIP 中包含禁止打包的 Node.js、Git、Git Bash 或 PortableGit"
}
```

构建脚本必须显示解压后 smoke test 和 `doctor` 成功。发现 `dirty: true`、版本不一致、哈希不一致或禁止文件时，不得发布。

## 六、创建并推送 Git 标签

本地发布物全部验证成功后再创建标签：

```powershell
$Tag = "v$Version"

if (git tag --list $Tag) {
  throw "标签 $Tag 已存在，禁止覆盖"
}

git tag -a $Tag -m "ATEVA Agent $Version"
git push origin develop
git push origin $Tag
git ls-remote --tags origin "refs/tags/$Tag"
```

只有分支和标签都推送成功后，才能上传 Package 和创建 Release。禁止使用 `--force`。

## 七、准备短期 GitLab 发布令牌

发布需要当前用户拥有项目发布权限，并创建带 `api` scope 的 GitLab Personal Access Token。GitLab 17.5.1 的入口为：

```text
头像 → 偏好设置 → 访问令牌
```

建议使用短有效期，名称可填写 `ATEVA manual publisher`。令牌只会显示一次，不要粘贴到对话。

用户在 PowerShell 中执行：

```powershell
$publishToken = Read-Host "粘贴 GitLab Token" -MaskInput

[Environment]::SetEnvironmentVariable(
  "ATEVA_GITLAB_PUBLISH_TOKEN",
  $publishToken,
  "User"
)

Remove-Variable publishToken
```

Agent 只能检查是否已配置，不能输出内容：

```powershell
$Token = [Environment]::GetEnvironmentVariable(
  "ATEVA_GITLAB_PUBLISH_TOKEN",
  "User"
)

if ([string]::IsNullOrWhiteSpace($Token)) {
  throw "尚未配置 ATEVA_GITLAB_PUBLISH_TOKEN"
}
```

## 八、上传 Generic Package

以下命令从 `$ReleaseDirectory` 上传三个文件。执行前确认 `$Version`、`$ReleaseDirectory` 等变量仍指向本次发布：

```powershell
$ErrorActionPreference = "Stop"
$Token = [Environment]::GetEnvironmentVariable(
  "ATEVA_GITLAB_PUBLISH_TOKEN",
  "User"
)
if ([string]::IsNullOrWhiteSpace($Token)) {
  throw "ATEVA_GITLAB_PUBLISH_TOKEN 未配置"
}

$Headers = @{ "PRIVATE-TOKEN" = $Token }
$GitLab = "http://192.168.8.160"
$ProjectPath = [Uri]::EscapeDataString(
  "atechai/localagent-tools/ateva-agent"
)
$ApiBase = "$GitLab/api/v4/projects/$ProjectPath"
$PackageBase = "$ApiBase/packages/generic/ateva-agent/$Version"
$ReleaseRoot = (Resolve-Path $ReleaseDirectory).Path

$Names = @(
  "ateva-agent-$Version-win-x64.zip",
  "ateva-agent-$Version-win-x64.zip.sha256",
  "ateva-agent-$Version-win-x64.manifest.json"
)

$Project = Invoke-RestMethod `
  -Method Get `
  -Uri $ApiBase `
  -Headers $Headers

if ($Project.path_with_namespace -ne "atechai/localagent-tools/ateva-agent") {
  throw "GitLab Token 指向了意外项目"
}

try {
  $null = Invoke-RestMethod `
    -Method Get `
    -Uri "$ApiBase/releases/v$Version" `
    -Headers $Headers
  throw "Release v$Version 已存在，禁止覆盖"
} catch {
  if ($_.Exception.Message -eq "Release v$Version 已存在，禁止覆盖") {
    throw
  }
  if ($_.Exception.Response.StatusCode.value__ -ne 404) {
    throw
  }
}

foreach ($Name in $Names) {
  $Path = Join-Path $ReleaseRoot $Name
  if (-not (Test-Path $Path -PathType Leaf)) {
    throw "缺少发布文件：$Path"
  }

  $Response = Invoke-RestMethod `
    -Method Put `
    -Uri "$PackageBase/$Name" `
    -Headers $Headers `
    -InFile $Path `
    -ContentType "application/octet-stream"

  if ($Response.message -ne "201 Created") {
    throw "上传 $Name 后 GitLab 未返回 201 Created"
  }
  Write-Host "Uploaded: $Name"
}
```

Package 版本视为不可变。如果同一版本已有文件、发生 `409`，或上次上传只完成了一部分，不要盲目重复上传：

1. 在 GitLab Package Registry 检查已有文件。
2. 比较远端 manifest、SHA256、ZIP 长度与本地发布物。
3. 内容完全一致时只补传缺少的文件。
4. 任何内容不一致时停止，并发布更高的补丁版本。

## 九、创建 GitLab Release

Release notes 应概括从上一稳定标签到当前标签的用户可见变化：

```powershell
$PreviousTag = git tag --sort=-v:refname |
  Where-Object { $_ -ne "v$Version" } |
  Select-Object -First 1

git log "$PreviousTag..v$Version" --pretty=format:"- %s"
```

确认文字后创建 Release。下面的 `$ReleaseNotes` 内容应根据本次实际改动填写：

```powershell
$ZipName = "ateva-agent-$Version-win-x64.zip"
$ChecksumName = "$ZipName.sha256"
$ManifestName = "ateva-agent-$Version-win-x64.manifest.json"
$LocalSha = (
  Get-FileHash (Join-Path $ReleaseRoot $ZipName) -Algorithm SHA256
).Hash.ToLowerInvariant()

$ReleaseNotes = @"
ATEVA Agent Windows x64 内部发布 $Version。

主要变化：
- 根据本次 git log 填写用户可见变化

运行要求：Node.js >= 22.19.0、Git for Windows（含 Git Bash）、Windows x64。
SHA256: $LocalSha
"@

$ReleaseBody = @{
  name = "ATEVA Agent v$Version"
  tag_name = "v$Version"
  description = $ReleaseNotes
  assets = @{
    links = @(
      @{
        name = $ZipName
        url = "$PackageBase/$ZipName"
        direct_asset_path = "/ateva-agent/windows-x64/package.zip"
        link_type = "package"
      },
      @{
        name = $ChecksumName
        url = "$PackageBase/$ChecksumName"
        direct_asset_path = "/ateva-agent/windows-x64/package.zip.sha256"
        link_type = "other"
      },
      @{
        name = $ManifestName
        url = "$PackageBase/$ManifestName"
        direct_asset_path = "/ateva-agent/windows-x64/manifest.json"
        link_type = "other"
      }
    )
  }
} | ConvertTo-Json -Depth 8

$Release = Invoke-RestMethod `
  -Method Post `
  -Uri "$ApiBase/releases" `
  -Headers $Headers `
  -ContentType "application/json; charset=utf-8" `
  -Body ([Text.Encoding]::UTF8.GetBytes($ReleaseBody))

if ($Release.tag_name -ne "v$Version") {
  throw "GitLab 创建了意外的 Release"
}
if ($Release.assets.links.Count -ne 3) {
  throw "Release 没有包含三个资源链接"
}

$Release._links.self
```

## 十、验证远程 Release 和自动更新地址

不能只根据 GitLab 返回 `201` 判断完成。必须通过固定的 latest 地址重新下载 manifest 和 SHA256：

```powershell
$LatestRelease = Invoke-RestMethod `
  -Method Get `
  -Uri "$ApiBase/releases/permalink/latest" `
  -Headers $Headers

if ($LatestRelease.tag_name -ne "v$Version") {
  throw "GitLab latest Release 不是 v$Version"
}
if ($LatestRelease.assets.links.Count -ne 3) {
  throw "GitLab latest Release 资源数量不是 3"
}

$LatestManifestUrl = "$ApiBase/releases/permalink/latest/downloads/ateva-agent/windows-x64/manifest.json"
$LatestChecksumUrl = "$ApiBase/releases/permalink/latest/downloads/ateva-agent/windows-x64/package.zip.sha256"

$ManifestResponse = Invoke-WebRequest `
  -Method Get `
  -Uri $LatestManifestUrl `
  -Headers $Headers
$ManifestText = if ($ManifestResponse.Content -is [byte[]]) {
  [Text.Encoding]::UTF8.GetString($ManifestResponse.Content)
} else {
  [string]$ManifestResponse.Content
}
$RemoteManifest = $ManifestText.TrimStart([char]0xFEFF) |
  ConvertFrom-Json

$ChecksumResponse = Invoke-WebRequest `
  -Method Get `
  -Uri $LatestChecksumUrl `
  -Headers $Headers
$RemoteChecksum = if ($ChecksumResponse.Content -is [byte[]]) {
  [Text.Encoding]::UTF8.GetString($ChecksumResponse.Content)
} else {
  [string]$ChecksumResponse.Content
}
$RemoteChecksum = $RemoteChecksum.TrimStart([char]0xFEFF).Trim()

if ($ManifestResponse.StatusCode -ne 200) {
  throw "latest manifest 未返回 HTTP 200"
}
if ($ChecksumResponse.StatusCode -ne 200) {
  throw "latest SHA256 未返回 HTTP 200"
}
if ($RemoteManifest.version -ne $Version) {
  throw "远端 manifest 版本不匹配"
}
if ($RemoteManifest.archive.sha256 -ne $LocalSha) {
  throw "远端 manifest SHA256 不匹配"
}
if (-not $RemoteChecksum.StartsWith($LocalSha)) {
  throw "远端 SHA256 文件不匹配"
}

$RequiredPaths = @(
  "/ateva-agent/windows-x64/package.zip",
  "/ateva-agent/windows-x64/package.zip.sha256",
  "/ateva-agent/windows-x64/manifest.json"
)
foreach ($Path in $RequiredPaths) {
  if (-not (
    $LatestRelease.assets.links.direct_asset_url |
      Where-Object { $_ -like "*$Path" }
  )) {
    throw "Release 缺少 direct asset path：$Path"
  }
}
```

验证全部通过后，清除临时发布令牌：

```powershell
[Environment]::SetEnvironmentVariable(
  "ATEVA_GITLAB_PUBLISH_TOKEN",
  $null,
  "User"
)
Remove-Variable Token -ErrorAction SilentlyContinue
```

如果验证失败，不要先删除令牌；保留它完成诊断和安全重试。无论最终成功还是放弃本次发布，都应在任务结束前清除环境变量。

## 十一、发布结果交付

Agent 最终必须向用户报告：

- 发布版本和 Git 标签。
- GitLab Release 页面。
- 本地 ZIP 的绝对路径。
- ZIP 字节数和 SHA256。
- latest manifest 地址及验证结果。
- 三个 Release 资源是否齐全。
- 发布令牌是否已从用户环境变量删除。
- 员工电脑要求：Windows x64、Node.js `22.19.0+`、Git for Windows（含 Git Bash），无需 WSL。

员工从 Release 页面下载 ZIP，解压后首次安装：

```powershell
pwsh -ExecutionPolicy Bypass -File .\install-user.ps1
ateva-agent doctor
```

手工更新：

```powershell
ateva-agent update check
ateva-agent update install --yes
```

私有 GitLab 项目需要单独下发只读的 `ATEVA_UPDATE_TOKEN`。发布用的 `ATEVA_GITLAB_PUBLISH_TOKEN` 权限更高，绝不能下发给普通员工。

## 失败处理原则

- **测试或构建失败：** 修复代码并重新执行完整检查，不得带失败结果发布。
- **工作树不干净：** 区分本次发布改动和用户无关改动；不得擅自丢弃、暂存或覆盖用户改动。
- **标签已存在：** 使用更高版本，不得删除或强推标签。
- **Package 或 Release 已存在：** 先核对远端内容；内容不同必须使用更高版本。
- **只上传了部分文件：** 比对已上传文件，仅补传完全相同发布批次中缺少的文件。
- **Release 创建失败但 Package 已完整上传：** 修复权限或请求格式后，使用同一标签和已验证 Package 创建 Release。
- **远端哈希不一致：** 立即停止发布，不得让员工下载；使用更高版本重新构建和发布。
- **错误 Release 已被员工看到：** 不擅自删除历史记录。先告知用户，再决定标记说明或发布新的修复版本。
- **令牌返回 `401` 或 `403`：** 检查 Token 是否过期、是否具有 `api` scope，以及用户是否有项目发布权限。
