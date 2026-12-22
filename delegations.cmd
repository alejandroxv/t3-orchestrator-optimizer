@echo off
rem delegations.cmd - Windows wrapper for delegations.mjs
rem
rem Usage:  delegations.cmd list
rem       delegations.cmd add --modelo refuseless/glm-5.3-abliterated --tipo modelo --destino refuseless/deepseek-v4.1-flash-fast
rem       delegations.cmd --help
rem
rem Looks for node on the PATH; if not found, tries the usual install path.
rem Passes the script's exit code through as is (0 ok, 1 data error, 2 usage error).

setlocal
set "SCRIPT=%~dp0delegations.mjs"

where node >nul 2>nul
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" (
    "%ProgramFiles%\nodejs\node.exe" "%SCRIPT%" %*
    exit /b %ERRORLEVEL%
  )
  echo error: no encuentro node en el PATH. Instala Node.js 18+ o anade su carpeta al PATH. 1>&2
  exit /b 1
)

node "%SCRIPT%" %*
exit /b %ERRORLEVEL%
