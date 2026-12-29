@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required.
  echo Install it from https://nodejs.org and then run this file again.
  pause
  exit /b 1
)

echo Starting Atlas on http://127.0.0.1:4310 ...
echo Press Ctrl+C in this window to stop Atlas.
echo.
node server.js --open
if errorlevel 1 pause
