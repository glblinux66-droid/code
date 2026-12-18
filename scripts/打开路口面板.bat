@echo off
chcp 65001 >nul
REM ============================================================
REM  路口渠化面板 —— Chrome 应用模式启动（无地址栏、无浏览器标题后缀）
REM ------------------------------------------------------------
REM  用法:   打开路口面板.bat ^<路口ID^>
REM  示例:   打开路口面板.bat 12
REM
REM  前提:
REM    1. 前端服务已启动（npm run dev，默认 localhost:5173）
REM    2. 主窗口在本会话中已打开过该路口面板一次
REM       （主窗口缓存了该路口的静态渠化数据并代持 websocket，
REM         应用模式窗口经 Channel 向主窗口取数，本身无地址栏）
REM  可按路口建立多个桌面快捷方式，各自填写不同路口ID。
REM ============================================================
setlocal
set "IID=%~1"
if "%IID%"=="" (
  echo 用法: %~nx0 ^<路口ID^>   例如: %~nx0 12
  pause
  exit /b 1
)
start "" chrome --app="http://localhost:5173/intersection-panel?iid=%IID%"
