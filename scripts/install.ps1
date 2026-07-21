param(
  [string]$Source = (Resolve-Path (Join-Path $PSScriptRoot "..")),
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$nodeVersion = (& node --version).TrimStart("v")
if ([version]$nodeVersion -lt [version]"22.19.0") {
  throw "ATEVA Agent requires Node.js 22.19.0 or newer (found $nodeVersion)."
}
if (-not $SkipBuild) {
  & npm --prefix $Source run check
  if ($LASTEXITCODE -ne 0) { throw "ATEVA Agent validation failed." }
}
& npm install --global --save-exact $Source
if ($LASTEXITCODE -ne 0) { throw "ATEVA Agent installation failed." }
& ateva-agent doctor
