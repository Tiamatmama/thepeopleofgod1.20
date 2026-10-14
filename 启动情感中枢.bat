@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

rem 便携包优先用同包内置的 node，没有则回退到系统 PATH 上的 node
set "NODE_EXE=%~dp0runtime\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

"%NODE_EXE%" "%~dp0scripts\launch.js"
if errorlevel 1 pause
endlocal
