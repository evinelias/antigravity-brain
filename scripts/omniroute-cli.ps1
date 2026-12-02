$ErrorActionPreference = "Stop"

$WorkspaceRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $WorkspaceRoot ".omniroute-data"
$TmpRuntime = Join-Path $WorkspaceRoot ".tmp-runtime"

New-Item -ItemType Directory -Force -Path $DataDir, $TmpRuntime | Out-Null

$env:DATA_DIR = $DataDir
$env:TEMP = $TmpRuntime
$env:TMP = $TmpRuntime

$LocalBin = Join-Path $WorkspaceRoot "tools\omniroute\node_modules\.bin\omniroute.cmd"
if (-not (Test-Path $LocalBin)) {
    Write-Error "Local OmniRoute binary not found at '$LocalBin'. Run 'npm install omniroute@latest' in tools\omniroute first."
    exit 1
}

& $LocalBin @args
exit $LASTEXITCODE
