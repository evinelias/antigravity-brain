$ErrorActionPreference = "Stop"

$WorkspaceRoot = Split-Path -Parent $PSScriptRoot
$TmpRuntime = Join-Path $WorkspaceRoot ".tmp-runtime"
$LogsDir = Join-Path $TmpRuntime "logs"
New-Item -ItemType Directory -Force -Path $TmpRuntime, $LogsDir | Out-Null

$env:TEMP = $TmpRuntime
$env:TMP = $TmpRuntime

function Test-BrainReady {
    try {
        $s = Invoke-RestMethod -Uri "http://127.0.0.1:20129/api/status" -TimeoutSec 2
        if ($s.omniroute.online -eq $true -and $s.mcpBridgeReady -eq $true -and $s.brainComboModels.Count -gt 0) {
            return $s
        }
    } catch {}
    return $null
}

$ready = Test-BrainReady
if ($ready) {
    Write-Host "Brain stack already online (chain: $($ready.brainComboModels -join ' -> '))"
    exit 0
}

$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bun) {
    $fallbackBun = Join-Path $env:USERPROFILE ".bun\bin\bun.exe"
    if (Test-Path $fallbackBun) { $bun = $fallbackBun }
}
if (-not $bun) {
    Write-Error "bun executable not found on PATH."
    exit 1
}

$cpScript = Join-Path $WorkspaceRoot "scripts\control-panel.ts"
$logFile = Join-Path $LogsDir "control-panel.log"
$cmd = "cmd.exe /c `"set TEMP=$TmpRuntime&& set TMP=$TmpRuntime&& `"$bun`" run `"$cpScript`" > `"$logFile`" 2>&1`""

$spawn = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $cmd
    CurrentDirectory = $WorkspaceRoot
}
if ($spawn.ReturnValue -ne 0) {
    Write-Error "Failed to spawn control-panel.ts (ReturnValue=$($spawn.ReturnValue))."
    exit 1
}

Write-Host "Starting Brain stack (control-panel PID=$($spawn.ProcessId))..."
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    $ready = Test-BrainReady
    if ($ready) {
        Write-Host "Brain stack ready (chain: $($ready.brainComboModels -join ' -> '))"
        exit 0
    }
}

Write-Error "Brain stack did not become ready within 30s. Check http://127.0.0.1:20129 or $logFile."
exit 1
