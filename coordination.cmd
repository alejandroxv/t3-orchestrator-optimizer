@echo off
rem coordination.cmd - Windows wrapper for coordination.mjs
rem
rem Usage:  coordination.cmd reclamar ui/public --agente claude --ttl 1800
rem       coordination.cmd estado
rem       coordination.cmd ejecutar ui/public -- node build-exe.mjs
rem       coordination.cmd --help
rem
rem Looks for node on the PATH; if not found, tries the usual install path.
rem Passes the script's exit code through as is (0 ok, 1 error, 3 busy, 4 not claimed).

setlocal
set "SCRIPT=%~dp0coordination.mjs"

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
