@echo off
setlocal enabledelayedexpansion
title Firefly installer - Python + Node.js

echo ============================================================
echo    Firefly prerequisite installer (Python + Node.js)
echo    Detects Windows 7 / 8 / 8.1 / 10 / 11 and installs the
echo    right versions automatically.
echo ============================================================
echo.

:: ============ 1. self-elevate (installs need admin) ============
net session >nul 2>&1
if errorlevel 1 (
    echo This installer needs administrator rights.
    echo Relaunching elevated - click "Yes" on the prompt...
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

:: ============ 2. detect Windows edition ============
:: ver -> "Microsoft Windows [Version 10.0.19045.3803]"
set "MAJOR=" & set "MINOR=" & set "BUILD="
for /f "tokens=2 delims=[]" %%a in ('ver') do set "VERSTR=%%a"
set "VERNUM=%VERSTR:Version =%"
for /f "tokens=1-3 delims=." %%a in ("%VERNUM%") do set "MAJOR=%%a" & set "MINOR=%%b" & set "BUILD=%%c"
if "%BUILD%"=="" set "BUILD=0"

set "WINNAME=Windows (unknown edition)"
if "%MAJOR%.%MINOR%"=="6.1" set "WINNAME=Windows 7"
if "%MAJOR%.%MINOR%"=="6.2" set "WINNAME=Windows 8"
if "%MAJOR%.%MINOR%"=="6.3" set "WINNAME=Windows 8.1"
if "%MAJOR%"=="10" if %BUILD% GEQ 22000 (set "WINNAME=Windows 11") else set "WINNAME=Windows 10"

:: 6.x = legacy branch: Python 3.8.10 + Node 16 (last versions
:: that run reliably on Win7/8/8.1). 10.x = modern branch.
set "OLD=0"
if "%MAJOR%"=="6" set "OLD=1"

echo Detected: !WINNAME!  [NT !MAJOR!.!MINOR!.!BUILD!]
if "!OLD!"=="1" echo Legacy branch: Python 3.8.10 + Node.js 16.20.2
echo.

:: ============ 3. architecture + winget ============
set "BITS=x64"
if "%PROCESSOR_ARCHITECTURE%"=="x86" if not defined PROCESSOR_ARCHITEW6432 set "BITS=x86"

set "WINGET=0"
where winget >nul 2>&1 && set "WINGET=1"

:: already installed? (use --version, not "where": the Microsoft
:: Store "python.exe" stub pretends to exist but returns 9009)
set "HAVE_PY=0"
python --version >nul 2>&1 && set "HAVE_PY=1"
py --version >nul 2>&1 && set "HAVE_PY=1"

set "HAVE_NODE=0"
node --version >nul 2>&1 && set "HAVE_NODE=1"

:: ============ 4. Python ============
echo.
if "!HAVE_PY!"=="1" (
    echo [SKIP] Python already installed.
    goto :node
)
if "!OLD!"=="1" goto :py_legacy
goto :py_modern

:py_legacy
echo [INSTALL] Python 3.8.10 - the newest Python that runs on !WINNAME!
if "!BITS!"=="x64" (
    call :download "https://www.python.org/ftp/python/3.8.10/python-3.8.10-amd64.exe" "%TMP%\python-installer.exe"
) else (
    call :download "https://www.python.org/ftp/python/3.8.10/python-3.8.10.exe" "%TMP%\python-installer.exe"
)
if errorlevel 1 goto :fail
echo Installing Python silently - please wait 1-3 minutes...
"%TMP%\python-installer.exe" /quiet InstallAllUsers=1 PrependPath=1 Include_test=0
if errorlevel 1 goto :fail
echo [OK] Python 3.8.10 installed.
goto :node

:py_modern
if "!WINGET!"=="1" (
    echo [INSTALL] Python 3.12 via winget...
    winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
    if errorlevel 1 goto :py_direct
    echo [OK] Python 3.12 installed via winget.
    goto :node
)
:py_direct
echo [INSTALL] Python 3.12 - direct download...
if "!BITS!"=="x64" (
    call :download "https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe" "%TMP%\python-installer.exe"
) else (
    call :download "https://www.python.org/ftp/python/3.12.10/python-3.12.10.exe" "%TMP%\python-installer.exe"
)
if errorlevel 1 goto :fail
echo Installing Python silently - please wait 1-3 minutes...
"%TMP%\python-installer.exe" /quiet InstallAllUsers=1 PrependPath=1 Include_test=0
if errorlevel 1 goto :fail
echo [OK] Python 3.12 installed.
goto :node

:: ============ 5. Node.js ============
:node
echo.
if "!HAVE_NODE!"=="1" (
    echo [SKIP] Node.js already installed.
    goto :done
)
if "!OLD!"=="1" goto :node_legacy
goto :node_modern

:node_legacy
echo [INSTALL] Node.js 16.20.2 - the newest Node that runs on !WINNAME!
if "!BITS!"=="x64" (
    call :download "https://nodejs.org/dist/v16.20.2/node-v16.20.2-x64.msi" "%TMP%\node-installer.msi"
) else (
    call :download "https://nodejs.org/dist/v16.20.2/node-v16.20.2-x86.msi" "%TMP%\node-installer.msi"
)
if errorlevel 1 goto :fail
echo Installing Node.js silently...
msiexec /i "%TMP%\node-installer.msi" /qn /norestart
if errorlevel 1 goto :fail
echo [OK] Node.js 16 installed.
goto :done

:node_modern
if "!WINGET!"=="1" (
    echo [INSTALL] Node.js LTS via winget...
    winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    if errorlevel 1 goto :node_direct
    echo [OK] Node.js LTS installed via winget.
    goto :done
)
:node_direct
echo [INSTALL] Node.js 22 LTS - direct download...
if "!BITS!"=="x64" (
    call :download "https://nodejs.org/dist/v22.14.0/node-v22.14.0-x64.msi" "%TMP%\node-installer.msi"
) else (
    call :download "https://nodejs.org/dist/v22.14.0/node-v22.14.0-x86.msi" "%TMP%\node-installer.msi"
)
if errorlevel 1 goto :fail
echo Installing Node.js silently...
msiexec /i "%TMP%\node-installer.msi" /qn /norestart
if errorlevel 1 goto :fail
echo [OK] Node.js 22 installed.
goto :done

:: ============ 6. done ============
:done
echo.
echo ============================================================
echo   Finished!
echo.
echo   If "python" or "node" is still not recognized below,
echo   close this window and open a NEW terminal, then check:
echo       python --version
echo       node --version
echo.
echo   To start Firefly:  python server.py
echo ============================================================
echo.
python --version 2>nul
node --version 2>nul
pause
exit /b 0

:fail
echo.
echo [ERROR] A step failed - read the messages above.
echo If a DOWNLOAD failed, paste its URL into your browser and
echo run the downloaded installer by hand.
pause
exit /b 1

:: ============ helper: download URL -> file ============
:: %1 = URL, %2 = destination. Tries curl.exe (Win10 1803+),
:: then PowerShell, then bitsadmin.
:download
echo Downloading %~1 ...
where curl.exe >nul 2>&1
if not errorlevel 1 (
    curl.exe -L --retry 3 -o "%~2" "%~1" && goto :dl_done
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; (New-Object Net.WebClient).DownloadFile('%~1','%~2')" && goto :dl_done
echo curl/powershell failed - trying bitsadmin...
bitsadmin /transfer ffdownload /download /priority high "%~1" "%~2"
:dl_done
if exist "%~2" (
    echo Download complete: %~2
    exit /b 0
)
echo [ERROR] Could not download: %~1
exit /b 1
