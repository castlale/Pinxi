@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 拼汐 PINXI - 本地拼图工作台
where node >nul 2>nul
if errorlevel 1 (
  echo [拼汐] 未找到 Node.js。请先安装 Node.js 22 或更新版本，再双击本文件。
  pause
  exit /b 1
)
echo.
echo   拼汐 PINXI 正在启动……
echo   浏览器地址：http://127.0.0.1:4173/
echo   保持本窗口开启；按 Ctrl+C 可停止本地服务。
echo   照片只在本机浏览器中处理，不会上传。
echo.
start "" "http://127.0.0.1:4173/"
node scripts\serve.cjs 4173
echo.
echo   本地服务已停止。
pause
