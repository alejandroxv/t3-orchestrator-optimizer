@echo off
rem coordination.cmd - Windows wrapper for coordination.mjs
rem
rem Usage:  coordination.cmd claim ui/public --agent claude --ttl 1800
rem       coordination.cmd status
rem       coordination.cmd run ui/public -- node build-exe.mjs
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
  call :detect_language
  goto :no_node
)

node "%SCRIPT%" %*
exit /b %ERRORLEVEL%

:no_node
if "%UI_LANG%"=="es" (
  echo error: no encuentro node en el PATH. Instala Node.js 18+ o anade su carpeta al PATH. 1>&2
) else (
  echo error: node was not found on the PATH. Install Node.js 18+ or add its folder to the PATH. 1>&2
)
exit /b 1

rem ------------------------------------------------------------------ interface language
rem Spanish if T3 Code is in Spanish, English otherwise. With node on the PATH it asks
rem uiLanguage() in lib/delegations-core.mjs; without node: ABLITERATED_OPTIMIZER_LANG, else the
rem system locale.
:detect_language
set "UI_LANG=en"
if defined ABLITERATED_OPTIMIZER_LANG (
  if /i "%ABLITERATED_OPTIMIZER_LANG:~0,2%"=="es" set "UI_LANG=es"
  goto :eof
)
if exist "%~dp0lib\delegations-core.mjs" (
  where node >nul 2>nul && for /f "delims=" %%l in ('node -e "import(require('url').pathToFileURL(process.argv[1]).href).then(m=>console.log(m.uiLanguage()),()=>console.log('en'))" "%~dp0lib\delegations-core.mjs" 2^>nul') do set "UI_LANG=%%l"
  where node >nul 2>nul && goto :eof
)
set "SYS_LOCALE="
for /f "tokens=3" %%a in ('reg query "HKCU\Control Panel\International" /v LocaleName 2^>nul ^| findstr /i LocaleName') do set "SYS_LOCALE=%%a"
if defined SYS_LOCALE if /i "%SYS_LOCALE:~0,2%"=="es" set "UI_LANG=es"
goto :eof
