@echo off
setlocal
title FLOP Console
echo Opening FLOP Console...
set "NODE_USE_SYSTEM_CA=1"
set "NODE_USE_ENV_PROXY=1"
if exist "%~dp0runtime\node.exe" goto launchPortable
where node >nul 2>nul || goto nodeRequired
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 goto nodeRequired
node "%~dp0windows-updater.mjs"
if errorlevel 1 goto failed
exit /b 0

:launchPortable
"%~dp0runtime\node.exe" "%~dp0web\server.mjs"
if errorlevel 1 goto failed
exit /b 0

:nodeRequired
echo This source checkout needs Node.js 22 or newer. The portable bundle includes Node.
:failed
pause
exit /b 1
