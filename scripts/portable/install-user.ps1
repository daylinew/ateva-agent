[CmdletBinding()]
param(
  [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA "ATEVA Agent"),
  [switch]$NoPathUpdate
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$MinimumNodeVersion = [version]"22.19.0"

$Node = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $Node) {
  throw "ATEVA Agent requires Node.js $MinimumNodeVersion or newer. Download it from https://nodejs.org/."
}
$NodeVersion = [version]((& $Node.Source -p "process.versions.node").Trim())
if ($NodeVersion -lt $MinimumNodeVersion) {
  throw "ATEVA Agent requires Node.js $MinimumNodeVersion or newer; found $NodeVersion."
}

$Git = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $Git) {
  throw "ATEVA Agent requires Git for Windows. Download it from https://git-scm.com/download/win."
}
$GitRoot = [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $Git.Source) ".."))
$Bash = Join-Path $GitRoot "bin\bash.exe"
if (-not (Test-Path -LiteralPath $Bash -PathType Leaf)) {
  throw "ATEVA Agent requires Git Bash from the same Git for Windows installation."
}
$env:PATH = "$(Join-Path $GitRoot 'cmd');$(Join-Path $GitRoot 'bin');$env:PATH"

$ReleaseInfoPath = Join-Path $PSScriptRoot "release-info.json"
$PayloadSource = Join-Path $PSScriptRoot "payload"
if (-not (Test-Path -LiteralPath $ReleaseInfoPath) -or -not (Test-Path -LiteralPath $PayloadSource)) {
  throw "Run install-user.ps1 from an extracted ATEVA Agent release directory."
}

$ReleaseInfo = Get-Content -LiteralPath $ReleaseInfoPath -Raw | ConvertFrom-Json
$Version = [string]$ReleaseInfo.version
if ($Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
  throw "The release contains an invalid version."
}

$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot)
$VersionsRoot = Join-Path $InstallRoot "versions"
$BinRoot = Join-Path $InstallRoot "bin"
$TargetRoot = Join-Path $VersionsRoot $Version
$StagingRoot = Join-Path $InstallRoot ".staging-$Version-$PID"

New-Item -ItemType Directory -Path $VersionsRoot, $BinRoot -Force | Out-Null
if (Test-Path -LiteralPath $StagingRoot) {
  Remove-Item -LiteralPath $StagingRoot -Recurse -Force
}

try {
  if (-not (Test-Path -LiteralPath $TargetRoot)) {
    Copy-Item -LiteralPath $PayloadSource -Destination $StagingRoot -Recurse -Force
    Get-ChildItem -LiteralPath $StagingRoot -File -Recurse |
      Unblock-File -ErrorAction SilentlyContinue

    $StagedEntrypoint = Join-Path $StagingRoot "app\dist\cli\index.js"
    $VersionOutput = (
      & $Node.Source "--enable-source-maps" $StagedEntrypoint "--version"
    ).Trim()
    if ($LASTEXITCODE -ne 0 -or $VersionOutput -ne "ateva-agent $Version") {
      throw "ATEVA Agent $Version failed its installation smoke test."
    }
    $GitOutput = (@(& $Git.Source --version) -join "").Trim()
    $BashOutput = (@(& $Bash -lc "printf ATEVA_BASH_OK") -join "").Trim()
    if (-not $GitOutput.StartsWith("git version ") -or $BashOutput -ne "ATEVA_BASH_OK") {
      throw "ATEVA Agent $Version failed its Git for Windows smoke test."
    }

    Move-Item -LiteralPath $StagingRoot -Destination $TargetRoot
  }

  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "launcher\installed-ateva-agent.cmd") -Destination (Join-Path $BinRoot "ateva-agent.cmd") -Force
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "launcher\installed-ateva-agent.ps1") -Destination (Join-Path $BinRoot "ateva-agent.ps1") -Force
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "launcher\rollback-ateva.ps1") -Destination (Join-Path $BinRoot "ateva-agent-rollback.ps1") -Force

  $CurrentFile = Join-Path $InstallRoot "current.txt"
  $PreviousFile = Join-Path $InstallRoot "previous.txt"
  if (Test-Path -LiteralPath $CurrentFile) {
    $PreviousVersion = (Get-Content -LiteralPath $CurrentFile -Raw).Trim()
    if ($PreviousVersion -and $PreviousVersion -ne $Version) {
      Set-Content -LiteralPath $PreviousFile -Value $PreviousVersion -Encoding ASCII
    }
  }

  $CurrentTemp = Join-Path $InstallRoot "current.$PID.tmp"
  Set-Content -LiteralPath $CurrentTemp -Value $Version -Encoding ASCII
  Move-Item -LiteralPath $CurrentTemp -Destination $CurrentFile -Force

  if (-not $NoPathUpdate) {
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $PathEntries = @($UserPath -split ";" | Where-Object { $_ })
    $AlreadyPresent = $PathEntries | Where-Object {
      [System.IO.Path]::GetFullPath($_).TrimEnd("\") -eq $BinRoot.TrimEnd("\")
    }
    if (-not $AlreadyPresent) {
      $UpdatedPath = (@($PathEntries) + $BinRoot) -join ";"
      [Environment]::SetEnvironmentVariable("Path", $UpdatedPath, "User")
    }
    $env:PATH = "$BinRoot;$env:PATH"
  }

  Write-Output "ATEVA Agent $Version installed for the current user."
  Write-Output "Install root: $InstallRoot"
  Write-Output "Command: ateva-agent"
  if (-not $NoPathUpdate) {
    Write-Output "Open a new terminal if the command is not visible in the current one."
  }
} finally {
  if (Test-Path -LiteralPath $StagingRoot) {
    Remove-Item -LiteralPath $StagingRoot -Recurse -Force
  }
}
