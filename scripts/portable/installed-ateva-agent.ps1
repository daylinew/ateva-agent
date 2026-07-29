$ErrorActionPreference = "Stop"
$MinimumNodeVersion = [version]"22.19.0"
$InstallRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$CurrentFile = Join-Path $InstallRoot "current.txt"

if (-not (Test-Path -LiteralPath $CurrentFile)) {
  throw "ATEVA Agent is not installed correctly: $CurrentFile is missing."
}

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

$Version = (Get-Content -LiteralPath $CurrentFile -Raw).Trim()
if ($Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
  throw "ATEVA Agent current.txt contains an invalid version."
}
$Entrypoint = Join-Path $InstallRoot "versions\$Version\app\dist\cli\index.js"
& $Node.Source "--enable-source-maps" $Entrypoint @args
exit $LASTEXITCODE
