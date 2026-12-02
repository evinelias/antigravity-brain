@echo off
setlocal
cd /d "%~dp0"

if not exist ".tmp-runtime" mkdir ".tmp-runtime"
set "TEMP=%~dp0.tmp-runtime"
set "TMP=%~dp0.tmp-runtime"

echo Stopping Antigravity Brain Stack...
powershell -NoProfile -Command "try { Invoke-RestMethod -Uri 'http://127.0.0.1:20129/api/stop-all' -Method POST -TimeoutSec 5 | Out-Null; Write-Host 'Control Panel stop-all acknowledged.' } catch { Write-Host 'Control Panel not responding; cleaning up PIDs...' }"

if exist ".tmp-runtime\brain-stack.pids.json" (
    powershell -NoProfile -Command "try { $p = Get-Content '.tmp-runtime\brain-stack.pids.json' -Raw | ConvertFrom-Json; foreach ($prop in $p.PSObject.Properties) { if ($prop.Value) { taskkill /PID $prop.Value /T /F 2>$null | Out-Null } }; Remove-Item '.tmp-runtime\brain-stack.pids.json' -Force -ErrorAction SilentlyContinue } catch {}"
)
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 20129,20128,2048,8083 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"

echo All Brain Stack processes stopped.
exit /b 0
