@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

if not exist ".tmp-runtime" mkdir ".tmp-runtime"
set "TEMP=%~dp0.tmp-runtime"
set "TMP=%~dp0.tmp-runtime"

powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:20129/api/health' -TimeoutSec 2 -UseBasicParsing; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel% equ 0 (
    echo Brain Control Panel is already running. Opening browser...
    start "" "http://127.0.0.1:20129"
    exit /b 0
)

echo Checking for updates on GitHub...
call bun scripts/auto-update.ts --startup
if errorlevel 1 echo [auto-update] Warning: update check failed, continuing startup...

echo Starting Antigravity Brain Control Panel on http://127.0.0.1:20129 ...
start "Antigravity Brain Control Panel" /D "%~dp0" cmd /c "bun run scripts/control-panel.ts"

for /L %%i in (1,1,20) do (
    powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:20129/api/health' -TimeoutSec 1 -UseBasicParsing; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
    if !errorlevel! equ 0 (
        start "" "http://127.0.0.1:20129"
        exit /b 0
    )
    timeout /t 1 /nobreak >nul
)

echo Opening http://127.0.0.1:20129 ...
start "" "http://127.0.0.1:20129"
exit /b 0
