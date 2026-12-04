@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [StarTalk] 未检测到 Node.js，请先前往 https://nodejs.org/ 安装 Node.js（建议 v20+）。
  pause
  exit /b 1
)
if not exist node_modules (
  echo [StarTalk] 首次启动，正在自动安装依赖，请稍候...
  call npm install --no-audit --no-fund
)
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:8790"
node server.mjs --tunnel
pause
