@echo off
setlocal
call :check_prerequisites
if errorlevel 1 exit /b %ERRORLEVEL%

for %%I in ("%~dp0..") do set "ATEVA_INSTALL_ROOT=%%~fI"
if not exist "%ATEVA_INSTALL_ROOT%\current.txt" (
  echo ATEVA Agent is not installed correctly: current.txt is missing. 1>&2
  exit /b 1
)
set /p ATEVA_VERSION=<"%ATEVA_INSTALL_ROOT%\current.txt"
set "ATEVA_PAYLOAD=%ATEVA_INSTALL_ROOT%\versions\%ATEVA_VERSION%"
node.exe --enable-source-maps "%ATEVA_PAYLOAD%\app\dist\cli\index.js" %*
exit /b %ERRORLEVEL%

:check_prerequisites
where node.exe >nul 2>&1
if errorlevel 1 (
  echo ATEVA Agent requires Node.js 22.19.0 or newer. Download it from https://nodejs.org/ 1>&2
  exit /b 1
)
node.exe -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)"
if errorlevel 1 (
  for /f "delims=" %%V in ('node.exe --version') do echo ATEVA Agent requires Node.js 22.19.0 or newer; found %%V. 1>&2
  exit /b 1
)

set "ATEVA_GIT_EXE="
for /f "delims=" %%G in ('where git.exe 2^>nul') do if not defined ATEVA_GIT_EXE set "ATEVA_GIT_EXE=%%G"
if not defined ATEVA_GIT_EXE (
  echo ATEVA Agent requires Git for Windows. Download it from https://git-scm.com/download/win 1>&2
  exit /b 1
)
for %%G in ("%ATEVA_GIT_EXE%") do set "ATEVA_GIT_CMD=%%~dpG"
for %%G in ("%ATEVA_GIT_CMD%..") do set "ATEVA_GIT_ROOT=%%~fG"

if not exist "%ATEVA_GIT_ROOT%\bin\bash.exe" (
  echo ATEVA Agent requires Git Bash from the same Git for Windows installation. 1>&2
  exit /b 1
)
set "PATH=%ATEVA_GIT_ROOT%\cmd;%ATEVA_GIT_ROOT%\bin;%PATH%"
exit /b 0
