@echo off
rem build-exe.cmd - builds the visual interface into dist\delegations.exe
rem
rem Double-click or:  build-exe.cmd
rem With options:   build-exe.cmd --clean
rem
rem Uses bun if it is on the PATH; otherwise the Node SEA path (needs Node 20+ and, the first
rem time, network to download postject).

setlocal
cd /d "%~dp0"
call :detect_language

where node >nul 2>nul
if errorlevel 1 (
  if "%UI_LANG%"=="es" (
    echo error: no encuentro node en el PATH. Instala Node.js 18+ o anade su carpeta al PATH. 1>&2
  ) else (
    echo error: node was not found on the PATH. Install Node.js 18+ or add its folder to the PATH. 1>&2
  )
  pause
  exit /b 1
)

node "%~dp0build-exe.mjs" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  if "%UI_LANG%"=="es" (
    echo La compilacion fallo ^(codigo %EXIT_CODE%^).
  ) else (
    echo The build failed ^(code %EXIT_CODE%^).
  )
  pause
  exit /b %EXIT_CODE%
)

echo.
if "%UI_LANG%"=="es" (
  echo Listo. El ejecutable esta en dist\delegations.exe
) else (
  echo Done. The executable is in dist\delegations.exe
)
pause
exit /b 0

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
