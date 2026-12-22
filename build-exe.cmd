@echo off
rem build-exe.cmd - builds the visual interface into dist\delegaciones.exe
rem
rem Double-click or:  build-exe.cmd
rem With options:   build-exe.cmd --clean
rem
rem Uses bun if it is on the PATH; otherwise the Node SEA path (needs Node 20+ and, the first
rem time, network to download postject).

setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo error: no encuentro node en el PATH. Instala Node.js 18+ o anade su carpeta al PATH. 1>&2
  pause
  exit /b 1
)

node "%~dp0build-exe.mjs" %*
set "CODIGO=%ERRORLEVEL%"

if not "%CODIGO%"=="0" (
  echo.
  echo La compilacion fallo ^(codigo %CODIGO%^).
  pause
  exit /b %CODIGO%
)

echo.
echo Listo. El ejecutable esta en dist\delegaciones.exe
pause
exit /b 0
