@echo off
setlocal

set "INSTALL_ROOT=%LOCALAPPDATA%\IRIS-CRM"
set "UPDATER_PS1=%INSTALL_ROOT%\update-iris-crm.ps1"
set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

if exist "%UPDATER_PS1%" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%UPDATER_PS1%" -Uninstall
) else if exist "%SCRIPT_DIR%\update-iris-crm.ps1" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\update-iris-crm.ps1" -Uninstall
) else (
    schtasks.exe /Delete /TN "IRIS-CRM-AutoUpdate" /F >nul 2>&1
    if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\IRIS-CRM-AutoUpdate.lnk" (
        del /F /Q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\IRIS-CRM-AutoUpdate.lnk"
    )
    echo Background auto-updates for CRM -^> IRIS have been removed.
)

echo.
pause
