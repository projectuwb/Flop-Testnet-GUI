@echo off
setlocal
title FLOP Console
set "NODE_USE_SYSTEM_CA=1"
set "NODE_USE_ENV_PROXY=1"
cd /d "%~dp0"
if exist "runtime\node.exe" goto launchPortable
where node >nul 2>nul || goto nodeRequired
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 goto nodeRequired
node web\launch-windows.mjs
if errorlevel 1 goto failed
exit /b 0

:launchPortable
"runtime\node.exe" web\server.mjs
if errorlevel 1 goto failed
exit /b 0

:nodeRequired
echo This source checkout needs Node.js 22 or newer. The portable bundle includes Node.
:failed
pause
exit /b 1
