@echo off
setlocal

set "REPO=ihorvasyliev-gh/IRIS-CRM"
set "INSTALL_ROOT=%LOCALAPPDATA%\IRIS-CRM"
set "UPDATER_PS1=%INSTALL_ROOT%\update-iris-crm.ps1"
set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

echo ============================================================
echo   CRM -^> IRIS Extension - One-Time Installer ^& Auto-Updater
echo ============================================================
echo.

if not exist "%INSTALL_ROOT%" mkdir "%INSTALL_ROOT%"

if exist "%SCRIPT_DIR%\update-iris-crm.ps1" (
    copy /Y "%SCRIPT_DIR%\update-iris-crm.ps1" "%UPDATER_PS1%" >nul
) else (
    echo Downloading updater from GitHub Releases...
    powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 12288 } catch { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 }; Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Headers @{'User-Agent'='IRIS-CRM-Installer/1.0'} -Uri ('https://github.com/' + $env:REPO + '/releases/latest/download/update-iris-crm.ps1') -OutFile $env:UPDATER_PS1"
    if errorlevel 1 (
        echo.
        echo ERROR: Could not download updater from GitHub.
        echo Check your internet connection and verify that a GitHub Release exists for %REPO%.
        echo.
        pause
        exit /b 1
    )
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%UPDATER_PS1%" -Install -SourceDir "%SCRIPT_DIR%"
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if not "%EXIT_CODE%"=="0" (
    echo Installation did not complete. See the message above for details.
)
pause
exit /b %EXIT_CODE%
