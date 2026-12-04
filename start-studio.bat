@echo off
cd /d "%~dp0"
set "NODE_BIN=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\nodejs\node.exe" (
    set "NODE_BIN=C:\Program Files\nodejs\node.exe"
  ) else (
    echo Node.js not found. Please install Node.js first.
    pause
    exit /b 1
  )
)
echo Starting NovelAI Studio at http://127.0.0.1:3721 ...
start "" cmd /c "timeout /t 1 /nobreak >nul & start http://127.0.0.1:3721"
"%NODE_BIN%" "studio\server.mjs"
pause
