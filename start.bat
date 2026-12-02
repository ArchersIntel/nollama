@echo off
rem Start Nollama. Double-click this file, or run it from a terminal.
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get it from https://nodejs.org and run this again.
  pause
  exit /b 1
)

rem Install dependencies on the first run, and again when package.json lists one that is missing.
node -e "const p=require('./package.json');const d={...p.dependencies,...p.devDependencies};for(const n in d)if(!require('fs').existsSync('node_modules/'+n+'/package.json'))process.exit(1)" >nul 2>nul
if errorlevel 1 (
  echo Installing dependencies, this takes a minute the first time...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

rem Electron downloads its runtime on first use; make sure it is there.
if not exist "node_modules\electron\dist\electron.exe" (
  echo Downloading the Electron runtime...
  node node_modules\electron\install.js
  if errorlevel 1 (
    echo Electron download failed.
    pause
    exit /b 1
  )
)

rem Launch without keeping this console window open. Pass --dev to open DevTools.
start "" "node_modules\electron\dist\electron.exe" . %*
endlocal
