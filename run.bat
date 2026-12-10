@echo off
setlocal
title AirShare - Local High-Speed File Transfer
cd /d "%~dp0"

echo ===================================================
echo   AirShare - Local High-Speed File Transfer
echo ===================================================
echo.

:: Free port 3000 from an orphaned AirShare (node.exe) instance. Matches port 3000 exactly
:: (not 30000-30009) and leaves any non-Node program on the port alone.
for /f "tokens=5" %%a in ('netstat -aon 2^>nul ^| findstr /R /C:":3000 .*LISTENING"') do (
    tasklist /FI "PID eq %%a" /NH 2>nul | find /I "node.exe" >nul && (
        echo Freeing port 3000 [PID: %%a]...
        taskkill /F /PID %%a >nul 2>&1
    )
)

:: Verify Node.js is installed
where node >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Node.js is not found in your PATH.
    echo Please install Node.js from https://nodejs.org/
    echo.
    pause
    exit /b 1
)

echo Starting AirShare server...
node server.js
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [ERROR] AirShare server exited unexpectedly [Exit code: %ERRORLEVEL%].
    pause
)
