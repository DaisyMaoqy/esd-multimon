@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

rem --- 0) Clear leftover Electron env: otherwise electron runs as plain Node ---
set "ELECTRON_RUN_AS_NODE="

rem --- 1) Use system Node + npm if both available ---
where node >nul 2>nul
if errorlevel 1 goto FIND_BUNDLED
where npm >nul 2>nul
if errorlevel 1 goto FIND_BUNDLED
goto RUN

rem --- 2) Otherwise use WorkBuddy bundled Node ---
:FIND_BUNDLED
set "NODE_DIR="
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if exist "%%~D\npm.cmd" set "NODE_DIR=%%~D"
)
if not defined NODE_DIR (
  echo [ERROR] Node.js not found. Please install Node.js from nodejs.org
  pause
  exit /b 1
)
set "PATH=%NODE_DIR%;%PATH%"
echo [INFO] Using bundled Node: %NODE_DIR%

:RUN
if not exist "node_modules\electron" (
  echo [INFO] First run: installing dependencies ^(electron only^)...
  call npm install --no-audit --no-fund
)
echo [INFO] Starting ESD Multi-Link Monitor...
echo [INFO] No hardware? Tick "mock mode" on each link in the config page.
call npm start

if errorlevel 1 (
  echo.
  echo [ERROR] Failed to start. See README.md for help.
  pause
)
