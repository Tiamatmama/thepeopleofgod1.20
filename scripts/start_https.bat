@echo off
title Emotion Center Server - HTTPS
cls

echo.
echo ====================================
echo   Emotion Center - HTTPS only
echo ====================================
echo.

cd /d "%~dp0.."

rem 便携包优先用同包内置的 node，没有则回退到系统 PATH 上的 node
set "NODE_PATH=%~dp0..\runtime\node.exe"
if not exist "%NODE_PATH%" set "NODE_PATH=node"
REM HTTPS only: listen on 41443, do NOT start HTTP 41888
set SERVER_MODE=https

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
echo [2/3] Check certs...
if not exist "certs\server.key" goto nocert
if not exist "certs\server.crt" goto nocert
echo OK: Certificates found
goto start

:nocert
echo ERROR: HTTPS certificate not found!
echo.
echo Need both files under certs\ :
echo   server.key
echo   server.crt
echo.
echo Generate them first (see README), or use start_http.bat instead.
echo.
pause
exit /b 1

:start
echo.
echo [3/3] Starting server (HTTPS only)...
echo.
echo Address: https://localhost:41443
echo Note: HTTP port is NOT started by this script
echo Self-signed cert: click "continue" when the browser warns.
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
