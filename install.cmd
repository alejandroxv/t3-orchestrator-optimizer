@echo off
rem One-click installer for Windows (t3-orchestrator-optimizer).
rem Checks that Node is present, runs install.mjs --opencode (or with the arguments you pass)
rem and leaves the window open so you can read the result.
rem
rem Examples:
rem   install.cmd
rem   install.cmd --all
rem   install.cmd --api-key TU_CLAVE
rem   install.cmd --pi
setlocal
set "AQUI=%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo ERROR: no encuentro Node.js en el PATH.
  echo.
  echo Instala Node.js 22 LTS o superior desde https://nodejs.org y vuelve a ejecutar este archivo.
  echo Si lo tienes instalado con nvm/fnm, abre una terminal nueva y prueba: node -v
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set "NODEV=%%v"
echo Usando Node %NODEV%
echo.

if "%~1"=="" (
  node "%AQUI%install.mjs" --opencode
) else (
  node "%AQUI%install.mjs" %*
)
set "CODIGO=%ERRORLEVEL%"

echo.
if "%CODIGO%"=="0" (
  echo Instalacion completada.
  echo Si tienes clave de Refuseless y aun no la guardaste:
  echo    install.cmd --set-key TU_CLAVE
) else (
  echo La instalacion termino con errores ^(codigo %CODIGO%^). Lee los mensajes de arriba.
)
echo.
pause
exit /b %CODIGO%
