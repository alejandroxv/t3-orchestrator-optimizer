@echo off
rem One-click installer for Windows (t3-orchestrator-optimizer).
rem Checks that Node is present, runs install.mjs --opencode (or with the arguments you pass)
rem and leaves the window open so you can read the result.
rem
rem Examples:
rem   install.cmd
rem   install.cmd --all
rem   install.cmd --api-key YOUR_KEY
rem   install.cmd --pi
setlocal
set "HERE=%~dp0"
call :detect_language

where node >nul 2>nul
if errorlevel 1 goto :no_node

for /f "delims=" %%v in ('node -v') do set "NODEV=%%v"
if "%UI_LANG%"=="es" (echo Usando Node %NODEV%) else (echo Using Node %NODEV%)
echo.

if "%~1"=="" (
  node "%HERE%install.mjs" --opencode
) else (
  node "%HERE%install.mjs" %*
)
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if "%EXIT_CODE%"=="0" goto :done
if "%UI_LANG%"=="es" (
  echo La instalacion termino con errores ^(codigo %EXIT_CODE%^). Lee los mensajes de arriba.
) else (
  echo The installation finished with errors ^(code %EXIT_CODE%^). Read the messages above.
)
goto :finish

:done
if "%UI_LANG%"=="es" (
  echo Instalacion completada.
  echo Si tienes clave de Refuseless y aun no la guardaste:
  echo    install.cmd --set-key TU_CLAVE
) else (
  echo Installation completed.
  echo If you have a Refuseless key and have not saved it yet:
  echo    install.cmd --set-key YOUR_KEY
)

:finish
echo.
pause
exit /b %EXIT_CODE%

:no_node
echo.
if "%UI_LANG%"=="es" (
  echo ERROR: no encuentro Node.js en el PATH.
  echo.
  echo Instala Node.js 22 LTS o superior desde https://nodejs.org y vuelve a ejecutar este archivo.
  echo Si lo tienes instalado con nvm/fnm, abre una terminal nueva y prueba: node -v
) else (
  echo ERROR: Node.js was not found on the PATH.
  echo.
  echo Install Node.js 22 LTS or later from https://nodejs.org and run this file again.
  echo If you installed it with nvm/fnm, open a new terminal and try: node -v
)
echo.
pause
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
