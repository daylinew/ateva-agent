[CmdletBinding()]
param(
  [string]$OutputDirectory = "artifacts",
  [string]$NodeArchive,
  [string]$PortableGitDirectory,
  [ValidateSet("stable", "beta")]
  [string]$Channel = "stable",
  [string]$PackageBaseUrl,
  [switch]$UseCurrentNode,
  [switch]$UseCurrentGit,
  [switch]$SkipCheck,
  [switch]$AllowDirty,
  [switch]$KeepStaging
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Package = Get-Content -LiteralPath (Join-Path $ProjectRoot "package.json") -Raw |
  ConvertFrom-Json
$Version = [string]$Package.version
$Platform = "win-x64"

if ($Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
  throw "package.json contains an invalid semantic version: $Version"
}
if ($env:CI_COMMIT_TAG -and $env:CI_COMMIT_TAG.TrimStart("v") -ne $Version) {
  throw "Git tag $($env:CI_COMMIT_TAG) does not match package version $Version."
}

if (-not $AllowDirty) {
  $GitStatus = @(& git -C $ProjectRoot status --porcelain)
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to inspect the Git worktree."
  }
  if ($GitStatus.Count -gt 0) {
    throw "Portable release builds require a clean worktree. Commit the release or pass -AllowDirty for a local test build."
  }
}

function Invoke-Checked {
  param(
    [Parameter(Mandatory)]
    [string]$Command,
    [Parameter(Mandatory)]
    [string[]]$Arguments,
    [string]$WorkingDirectory = $ProjectRoot
  )

  Push-Location $WorkingDirectory
  try {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "$Command exited with code $LASTEXITCODE."
    }
  } finally {
    Pop-Location
  }
}

function Copy-DirectoryContents {
  param(
    [Parameter(Mandatory)]
    [string]$Source,
    [Parameter(Mandatory)]
    [string]$Destination
  )

  New-Item -ItemType Directory -Path $Destination -Force | Out-Null
  Get-ChildItem -LiteralPath $Source -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $Destination -Recurse -Force
  }
}

function Resolve-OutputPath {
  param([Parameter(Mandatory)][string]$Path)

  if ([System.IO.Path]::IsPathRooted($Path)) {
    return [System.IO.Path]::GetFullPath($Path)
  }
  return [System.IO.Path]::GetFullPath((Join-Path $ProjectRoot $Path))
}

$OutputRoot = Resolve-OutputPath $OutputDirectory
New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null

$BuildId = [guid]::NewGuid().ToString("N")
$BuildRoot = Join-Path $ProjectRoot ".tmp\portable-build\$BuildId"
$ReleaseName = "ateva-agent-$Version-$Platform"
$ReleaseRoot = Join-Path $BuildRoot $ReleaseName
$PayloadRoot = Join-Path $ReleaseRoot "payload"
$RuntimeRoot = Join-Path $PayloadRoot "runtime"
$ToolsRoot = Join-Path $PayloadRoot "tools"
$BundledGitRoot = Join-Path $ToolsRoot "PortableGit"
$AppRoot = Join-Path $PayloadRoot "app"
$NodeExpandRoot = Join-Path $BuildRoot "node-runtime"

New-Item -ItemType Directory -Path $RuntimeRoot, $ToolsRoot, $AppRoot -Force |
  Out-Null

try {
  $NpmCommandInfo = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $NpmCommandInfo) {
    $NpmCommandInfo = Get-Command npm -ErrorAction Stop
  }
  $NpmCommand = $NpmCommandInfo.Source

  if ($SkipCheck) {
    Invoke-Checked -Command $NpmCommand -Arguments @("run", "build")
  } else {
    Invoke-Checked -Command $NpmCommand -Arguments @("run", "check")
  }

  if ($NodeArchive) {
    $ResolvedNodeArchive = (Resolve-Path -LiteralPath $NodeArchive).Path
    if ([System.IO.Path]::GetExtension($ResolvedNodeArchive) -ne ".zip") {
      throw "-NodeArchive must point to an official Windows Node.js ZIP distribution."
    }
    New-Item -ItemType Directory -Path $NodeExpandRoot -Force | Out-Null
    Expand-Archive -LiteralPath $ResolvedNodeArchive -DestinationPath $NodeExpandRoot -Force
    $NodeExecutable = Get-ChildItem -LiteralPath $NodeExpandRoot -Filter "node.exe" -File -Recurse |
      Sort-Object { $_.FullName.Length } |
      Select-Object -First 1
    if (-not $NodeExecutable) {
      throw "The Node.js archive does not contain node.exe."
    }
    Copy-DirectoryContents -Source $NodeExecutable.Directory.FullName -Destination $RuntimeRoot
  } elseif ($UseCurrentNode) {
    $NodeExecutable = Get-Command node.exe -ErrorAction Stop
    Copy-Item -LiteralPath $NodeExecutable.Source -Destination (Join-Path $RuntimeRoot "node.exe") -Force
    @(
      "This local test bundle contains only the current node.exe."
      "Official releases must use -NodeArchive so the complete Node.js distribution and license are included."
      "Source executable: $($NodeExecutable.Source)"
    ) | Set-Content -LiteralPath (Join-Path $RuntimeRoot "RUNTIME-NOTICE.txt") -Encoding UTF8
  } else {
    throw "Provide an official node-v*-win-x64.zip with -NodeArchive. Use -UseCurrentNode only for local smoke tests."
  }

  if ($PortableGitDirectory) {
    $ResolvedPortableGit = (Resolve-Path -LiteralPath $PortableGitDirectory).Path
    Copy-DirectoryContents -Source $ResolvedPortableGit -Destination $BundledGitRoot
  } elseif ($UseCurrentGit) {
    $CurrentGit = Get-Command git.exe -ErrorAction Stop
    $CurrentGitRoot = Split-Path -Parent (Split-Path -Parent $CurrentGit.Source)
    Copy-DirectoryContents -Source $CurrentGitRoot -Destination $BundledGitRoot
    @(
      "This local test bundle copied the currently installed Git for Windows."
      "Official releases must use -PortableGitDirectory with a pinned, internally mirrored PortableGit distribution."
      "Source directory: $CurrentGitRoot"
    ) | Set-Content -LiteralPath (Join-Path $BundledGitRoot "ATEVA-RUNTIME-NOTICE.txt") -Encoding UTF8
  } else {
    throw "Provide a pinned PortableGit directory with -PortableGitDirectory. Use -UseCurrentGit only for local smoke tests."
  }

  $BundledNode = Join-Path $RuntimeRoot "node.exe"
  $BundledGit = Join-Path $BundledGitRoot "cmd\git.exe"
  $BundledBash = Join-Path $BundledGitRoot "bin\bash.exe"
  foreach ($RequiredExecutable in @($BundledNode, $BundledGit, $BundledBash)) {
    if (-not (Test-Path -LiteralPath $RequiredExecutable -PathType Leaf)) {
      throw "The bundled runtime is incomplete: $RequiredExecutable"
    }
  }

  $NodeVersion = (& $BundledNode --version).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "The bundled Node.js runtime could not be executed."
  }
  $NodeCoreVersion = $NodeVersion.TrimStart("v").Split("-")[0]
  if ([version]$NodeCoreVersion -lt [version]"22.19.0") {
    throw "ATEVA Agent requires Node.js 22.19.0 or newer; the bundle contains $NodeVersion."
  }
  $NodeArchitecture = (& $BundledNode -p "process.arch").Trim()
  if ($NodeArchitecture -ne "x64") {
    throw "The portable Windows bundle requires an x64 Node.js runtime; found $NodeArchitecture."
  }

  $GitVersion = (& $BundledGit --version).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $GitVersion.StartsWith("git version ")) {
    throw "The bundled Git runtime could not be executed."
  }
  $BashProbe = (& $BundledBash -lc "printf ATEVA_BASH_OK").Trim()
  if ($LASTEXITCODE -ne 0 -or $BashProbe -ne "ATEVA_BASH_OK") {
    throw "The bundled Git Bash runtime could not execute commands."
  }

  foreach ($File in @("package.json", "package-lock.json")) {
    Copy-Item -LiteralPath (Join-Path $ProjectRoot $File) -Destination $AppRoot -Force
  }
  Copy-Item -LiteralPath (Join-Path $ProjectRoot "vendor") -Destination $AppRoot -Recurse -Force

  Invoke-Checked -Command $NpmCommand -Arguments @(
    "ci",
    "--omit=dev",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--prefer-offline"
  ) -WorkingDirectory $AppRoot

  $VendoredInstall = Join-Path $AppRoot "node_modules\@earendil-works\pi-coding-agent"
  if (-not (Test-Path -LiteralPath $VendoredInstall)) {
    throw "The production dependency installation omitted @earendil-works/pi-coding-agent."
  }
  $VendoredInstallItem = Get-Item -LiteralPath $VendoredInstall -Force
  $IsReparsePoint = (
    $VendoredInstallItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint
  ) -ne 0
  if ($IsReparsePoint) {
    Remove-Item -LiteralPath $VendoredInstall -Force
    Copy-Item -LiteralPath (Join-Path $AppRoot "vendor\pi-coding-agent") -Destination $VendoredInstall -Recurse -Force
  }

  foreach ($Directory in @("dist", "pi-runtime")) {
    Copy-Item -LiteralPath (Join-Path $ProjectRoot $Directory) -Destination $AppRoot -Recurse -Force
  }
  foreach ($File in @("README.md", "LICENSE", "THIRD_PARTY_NOTICES.md")) {
    Copy-Item -LiteralPath (Join-Path $ProjectRoot $File) -Destination $AppRoot -Force
  }

  foreach ($File in @("ateva-agent.cmd", "ateva-agent.ps1", "install-user.ps1")) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "portable\$File") -Destination $ReleaseRoot -Force
  }
  $LauncherRoot = Join-Path $ReleaseRoot "launcher"
  New-Item -ItemType Directory -Path $LauncherRoot -Force | Out-Null
  foreach ($File in @(
    "installed-ateva-agent.cmd",
    "installed-ateva-agent.ps1",
    "rollback-ateva.ps1"
  )) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "portable\$File") -Destination $LauncherRoot -Force
  }

  $GitCommit = if ($env:CI_COMMIT_SHA) {
    $env:CI_COMMIT_SHA
  } else {
    (& git -C $ProjectRoot rev-parse HEAD).Trim()
  }
  $Dirty = @(& git -C $ProjectRoot status --porcelain).Count -gt 0
  $ReleaseInfo = [ordered]@{
    schemaVersion = 1
    product = "ateva-agent"
    version = $Version
    channel = $Channel
    platform = $Platform
    nodeVersion = $NodeVersion
    gitVersion = $GitVersion
    gitCommit = $GitCommit
    dirty = $Dirty
    createdAt = [DateTimeOffset]::UtcNow.ToString("o")
    payloadDirectory = "payload"
    entrypoint = "payload/app/dist/cli/index.js"
  }
  $ReleaseInfo | ConvertTo-Json -Depth 5 |
    Set-Content -LiteralPath (Join-Path $ReleaseRoot "release-info.json") -Encoding UTF8

  $VersionOutput = (
    & $BundledNode "--enable-source-maps" (Join-Path $AppRoot "dist\cli\index.js") "--version"
  ).Trim()
  if ($LASTEXITCODE -ne 0 -or $VersionOutput -ne "ateva-agent $Version") {
    throw "Portable smoke test failed. Expected 'ateva-agent $Version', received '$VersionOutput'."
  }

  $ArchiveFile = "$ReleaseName.zip"
  $ArchivePath = Join-Path $OutputRoot $ArchiveFile
  if (Test-Path -LiteralPath $ArchivePath) {
    Remove-Item -LiteralPath $ArchivePath -Force
  }
  Compress-Archive -LiteralPath $ReleaseRoot -DestinationPath $ArchivePath -CompressionLevel Optimal

  $ArchiveHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  $ArchiveSize = (Get-Item -LiteralPath $ArchivePath).Length
  "$ArchiveHash  $ArchiveFile" |
    Set-Content -LiteralPath "$ArchivePath.sha256" -Encoding ASCII

  $ArchiveUrl = $null
  if ($PackageBaseUrl) {
    $ArchiveUrl = "$($PackageBaseUrl.TrimEnd('/'))/$Version/$ArchiveFile"
  }
  $UpdateManifest = [ordered]@{
    schemaVersion = 1
    product = "ateva-agent"
    version = $Version
    channel = $Channel
    platform = $Platform
    publishedAt = [DateTimeOffset]::UtcNow.ToString("o")
    archive = [ordered]@{
      file = $ArchiveFile
      url = $ArchiveUrl
      sha256 = $ArchiveHash
      size = $ArchiveSize
    }
    runtime = [ordered]@{
      nodeVersion = $NodeVersion
      architecture = $NodeArchitecture
      gitVersion = $GitVersion
      shell = "Git Bash"
    }
    gitCommit = $GitCommit
  }
  $ManifestPath = Join-Path $OutputRoot "$ReleaseName.manifest.json"
  $UpdateManifest | ConvertTo-Json -Depth 6 |
    Set-Content -LiteralPath $ManifestPath -Encoding UTF8

  $SmokeRoot = Join-Path $BuildRoot "archive-smoke"
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $SmokeRoot -Force
  $ExpandedRelease = Join-Path $SmokeRoot $ReleaseName
  $ExpandedLauncher = Join-Path $ExpandedRelease "ateva-agent.cmd"
  $ExpandedOutput = (& $ExpandedLauncher "--version").Trim()
  if ($LASTEXITCODE -ne 0 -or $ExpandedOutput -ne "ateva-agent $Version") {
    throw "The compressed archive failed its post-extraction CLI smoke test."
  }
  $ExpandedDoctor = & $ExpandedLauncher "doctor"
  if ($LASTEXITCODE -ne 0) {
    throw "The compressed archive failed its post-extraction doctor check: $ExpandedDoctor"
  }
  if ($ExpandedDoctor -notmatch "Git.+git version" -or $ExpandedDoctor -notmatch "Bash.+GNU bash") {
    throw "The extracted archive did not discover its bundled Git and Git Bash runtimes."
  }

  Write-Output "Portable ATEVA Agent bundle created:"
  Write-Output "  Archive:  $ArchivePath"
  Write-Output "  Manifest: $ManifestPath"
  Write-Output "  SHA-256:  $ArchiveHash"
  Write-Output "  Size:     $ArchiveSize bytes"
  Write-Output "  Runtime:  Node.js $NodeVersion; $GitVersion; Git Bash"
} finally {
  if (-not $KeepStaging -and (Test-Path -LiteralPath $BuildRoot)) {
    $ResolvedBuildRoot = [System.IO.Path]::GetFullPath($BuildRoot)
    $ExpectedParent = [System.IO.Path]::GetFullPath(
      (Join-Path $ProjectRoot ".tmp\portable-build")
    )
    if (-not $ResolvedBuildRoot.StartsWith(
      $ExpectedParent + [System.IO.Path]::DirectorySeparatorChar,
      [StringComparison]::OrdinalIgnoreCase
    )) {
      throw "Refusing to remove an unexpected staging path: $ResolvedBuildRoot"
    }
    Remove-Item -LiteralPath $ResolvedBuildRoot -Recurse -Force
  }
}
