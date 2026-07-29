[CmdletBinding()]
param()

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

$InstallRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$CurrentFile = Join-Path $InstallRoot "current.txt"
$PreviousFile = Join-Path $InstallRoot "previous.txt"
if (-not (Test-Path -LiteralPath $PreviousFile)) {
  throw "No previous ATEVA Agent version is available."
}

$CurrentVersion = (Get-Content -LiteralPath $CurrentFile -Raw).Trim()
$PreviousVersion = (Get-Content -LiteralPath $PreviousFile -Raw).Trim()
if ($PreviousVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
  throw "previous.txt contains an invalid version."
}

$Entrypoint = Join-Path $InstallRoot "versions\$PreviousVersion\app\dist\cli\index.js"
$VersionOutput = (
  & $Node.Source "--enable-source-maps" $Entrypoint "--version"
).Trim()
if ($LASTEXITCODE -ne 0 -or $VersionOutput -ne "ateva-agent $PreviousVersion") {
  throw "The previous ATEVA Agent version failed its CLI smoke test."
}

$CurrentTemp = Join-Path $InstallRoot "current.$PID.tmp"
$PreviousTemp = Join-Path $InstallRoot "previous.$PID.tmp"
Set-Content -LiteralPath $CurrentTemp -Value $PreviousVersion -Encoding ASCII
Set-Content -LiteralPath $PreviousTemp -Value $CurrentVersion -Encoding ASCII
Move-Item -LiteralPath $CurrentTemp -Destination $CurrentFile -Force
Move-Item -LiteralPath $PreviousTemp -Destination $PreviousFile -Force

Write-Output "ATEVA Agent rolled back from $CurrentVersion to $PreviousVersion."
