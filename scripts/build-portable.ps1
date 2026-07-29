[CmdletBinding()]
param(
  [string]$OutputDirectory = "artifacts",
  [ValidateSet("stable", "beta")]
  [string]$Channel = "stable",
  [string]$PackageBaseUrl,
  [string]$UpdateManifestUrl,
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
$MinimumNodeVersion = [version]"22.19.0"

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

function Resolve-OutputPath {
  param([Parameter(Mandatory)][string]$Path)

  if ([System.IO.Path]::IsPathRooted($Path)) {
    return [System.IO.Path]::GetFullPath($Path)
  }
  return [System.IO.Path]::GetFullPath((Join-Path $ProjectRoot $Path))
}

$BuildNodeInfo = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $BuildNodeInfo) {
  $BuildNodeInfo = Get-Command node -ErrorAction Stop
}
$BuildNode = $BuildNodeInfo.Source
$BuildNodeVersionText = (& $BuildNode -p "process.versions.node").Trim()
if ([version]$BuildNodeVersionText -lt $MinimumNodeVersion) {
  throw "ATEVA Agent requires Node.js $MinimumNodeVersion or newer; the build host has $BuildNodeVersionText."
}
$NodeArchitecture = (& $BuildNode -p "process.arch").Trim()
if ($NodeArchitecture -ne "x64") {
  throw "The Windows x64 package must be built with an x64 Node.js runtime; found $NodeArchitecture."
}

$BuildGitInfo = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $BuildGitInfo) {
  $BuildGitInfo = Get-Command git -ErrorAction Stop
}
$BuildGit = $BuildGitInfo.Source
$BuildGitVersion = (@(& $BuildGit --version) -join "").Trim()
if ($LASTEXITCODE -ne 0 -or -not $BuildGitVersion.StartsWith("git version ")) {
  throw "Git for Windows could not be executed."
}

$GitRoot = [System.IO.Path]::GetFullPath(
  (Join-Path (Split-Path -Parent $BuildGit) "..")
)
$BuildBash = Join-Path $GitRoot "bin\bash.exe"
if (-not (Test-Path -LiteralPath $BuildBash -PathType Leaf)) {
  throw "Git Bash was not found in the Git for Windows installation: $GitRoot"
}
$BashProbe = (@(& $BuildBash -lc "printf ATEVA_BASH_OK") -join "").Trim()
if ($LASTEXITCODE -ne 0 -or $BashProbe -ne "ATEVA_BASH_OK") {
  throw "Git Bash could not execute commands."
}
$BuildBashVersion = (@(& $BuildBash --version) -join "`n").Split("`n")[0].Trim()

$OutputRoot = Resolve-OutputPath $OutputDirectory
New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null

$BuildId = [guid]::NewGuid().ToString("N")
$BuildRoot = Join-Path $ProjectRoot ".tmp\portable-build\$BuildId"
$ReleaseName = "ateva-agent-$Version-$Platform"
$ReleaseRoot = Join-Path $BuildRoot $ReleaseName
$PayloadRoot = Join-Path $ReleaseRoot "payload"
$AppRoot = Join-Path $PayloadRoot "app"
New-Item -ItemType Directory -Path $AppRoot -Force | Out-Null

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
    $ResolvedVendoredInstall = [System.IO.Path]::GetFullPath($VendoredInstall)
    $ExpectedNodeModules = [System.IO.Path]::GetFullPath(
      (Join-Path $AppRoot "node_modules")
    )
    if (-not $ResolvedVendoredInstall.StartsWith(
      $ExpectedNodeModules + [System.IO.Path]::DirectorySeparatorChar,
      [StringComparison]::OrdinalIgnoreCase
    )) {
      throw "Refusing to remove an unexpected dependency link: $ResolvedVendoredInstall"
    }
    [System.IO.Directory]::Delete($ResolvedVendoredInstall)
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
    minimumNodeVersion = $MinimumNodeVersion.ToString()
    requiresGitForWindows = $true
    buildNodeVersion = $BuildNodeVersionText
    buildGitVersion = $BuildGitVersion
    gitCommit = $GitCommit
    dirty = $Dirty
    createdAt = [DateTimeOffset]::UtcNow.ToString("o")
    payloadDirectory = "payload"
    entrypoint = "payload/app/dist/cli/index.js"
    updateManifestUrl = $UpdateManifestUrl
  }
  $ReleaseInfo | ConvertTo-Json -Depth 5 |
    Set-Content -LiteralPath (Join-Path $ReleaseRoot "release-info.json") -Encoding UTF8

  if ($UpdateManifestUrl) {
    $ParsedUpdateManifestUrl = $null
    if (-not [Uri]::TryCreate($UpdateManifestUrl, [UriKind]::Absolute, [ref]$ParsedUpdateManifestUrl) -or
        $ParsedUpdateManifestUrl.Scheme -notin @("http", "https")) {
      throw "UpdateManifestUrl must be an absolute HTTP or HTTPS URL."
    }
    [ordered]@{ manifestUrl = $ParsedUpdateManifestUrl.AbsoluteUri } |
      ConvertTo-Json |
      Set-Content -LiteralPath (Join-Path $PayloadRoot "update-source.json") -Encoding UTF8
  }

  $VersionOutput = (
    & $BuildNode "--enable-source-maps" (Join-Path $AppRoot "dist\cli\index.js") "--version"
  ).Trim()
  if ($LASTEXITCODE -ne 0 -or $VersionOutput -ne "ateva-agent $Version") {
    throw "Portable smoke test failed. Expected 'ateva-agent $Version', received '$VersionOutput'."
  }

  $ArchiveFile = "$ReleaseName.zip"
  $ArchivePath = Join-Path $OutputRoot $ArchiveFile
  if (Test-Path -LiteralPath $ArchivePath) {
    Remove-Item -LiteralPath $ArchivePath -Force
  }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $BuildRoot,
    $ArchivePath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
  )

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
    requirements = [ordered]@{
      minimumNodeVersion = $MinimumNodeVersion.ToString()
      architecture = $NodeArchitecture
      gitForWindows = $true
      gitBash = $true
    }
    build = [ordered]@{
      nodeVersion = $BuildNodeVersionText
      gitVersion = $BuildGitVersion
      bashVersion = $BuildBashVersion
    }
    gitCommit = $GitCommit
  }
  $ManifestPath = Join-Path $OutputRoot "$ReleaseName.manifest.json"
  $UpdateManifest | ConvertTo-Json -Depth 6 |
    Set-Content -LiteralPath $ManifestPath -Encoding UTF8

  $SmokeRoot = Join-Path $BuildRoot "archive-smoke"
  New-Item -ItemType Directory -Path $SmokeRoot -Force | Out-Null
  [System.IO.Compression.ZipFile]::ExtractToDirectory($ArchivePath, $SmokeRoot)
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
  $ExpandedDoctorText = $ExpandedDoctor -join "`n"
  if ($ExpandedDoctorText -notmatch "Git.+git version" -or $ExpandedDoctorText -notmatch "Bash.+GNU bash") {
    throw "The extracted archive did not discover Git for Windows and Git Bash."
  }

  Write-Output "ATEVA Agent ZIP created:"
  Write-Output "  Archive:  $ArchivePath"
  Write-Output "  Manifest: $ManifestPath"
  Write-Output "  SHA-256:  $ArchiveHash"
  Write-Output "  Size:     $ArchiveSize bytes"
  Write-Output "  Requires: Node.js >= $MinimumNodeVersion; Git for Windows with Git Bash"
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
