@echo off
title 情感中枢服务器
cls

echo.
echo ====================================
echo       情感中枢系统 - 服务器
echo ====================================
echo.

cd /d "%~dp0.."

rem 便携包优先用同包内置的 node，没有则回退到系统 PATH 上的 node
set "NODE_PATH=%~dp0..\runtime\node.exe"
if not exist "%NODE_PATH%" set "NODE_PATH=node"

echo [1/3] Check Node.js...
"%NODE_PATH%" --version >nul 2>&1
if errorlevel 1 (
    echo ERROR: Node.js not found!
    echo.
    echo Please install Node.js, or put node.exe into runtime\
    echo.
    pause
    exit /b 1
)
echo OK: Node.js found

echo.
echo [2/3] Check project files...
if not exist "src\server\index.js" (
    echo ERROR: Server file not found!
    echo.
    pause
    exit /b 1
)
echo OK: Project files found

echo.
echo [3/3] Starting server...
echo.
echo Address: http://localhost:41888
echo Control: %~dp0..\public\continue.html
echo.
echo Press Ctrl+C to stop
echo.
echo ====================================
echo.

"%NODE_PATH%" "src\server\index.js"

if %errorlevel% neq 0 (
    echo.
    echo ERROR: Server exited with code %errorlevel%
    echo.
    pause
)

if %errorlevel% equ 0 (
    echo.
    echo Server stopped
    pause
)