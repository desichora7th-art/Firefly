@echo off
title Firefly
cd /d "%~dp0"
echo.
echo   Starting Firefly...
echo.

where py >nul 2>nul
if %errorlevel%==0 (
  py -3 server.py %*
) else (
  python server.py %*
)

echo.
echo   Firefly stopped.
pause
