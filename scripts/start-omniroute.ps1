$ErrorActionPreference = "Stop"

$WorkspaceRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $WorkspaceRoot ".omniroute-data"
$TmpRuntime = Join-Path $WorkspaceRoot ".tmp-runtime"

New-Item -ItemType Directory -Force -Path $DataDir, $TmpRuntime | Out-Null

$env:DATA_DIR = $DataDir
$env:TEMP = $TmpRuntime
$env:TMP = $TmpRuntime
$env:OMNIROUTE_SERVER_HOST = "127.0.0.1"
$env:REQUIRE_API_KEY = "true"
$env:PORT = "20128"

if ($env:INITIAL_PASSWORD -eq "CHANGEME") {
    Write-Error "Refusing to start: INITIAL_PASSWORD is still set to 'CHANGEME'. Run '.\scripts\omniroute-cli.ps1 setup' or set a secure INITIAL_PASSWORD before starting."
    exit 1
}

if (-not $env:INITIAL_PASSWORD) {
    Write-Warning "INITIAL_PASSWORD is not set in the environment. If this is your first-time setup, run '.\scripts\omniroute-cli.ps1 setup' to configure your password."
}

$LocalBin = Join-Path $WorkspaceRoot "tools\omniroute\node_modules\.bin\omniroute.cmd"
$OmniRouteBin = if (Test-Path $LocalBin) { $LocalBin } else { "omniroute" }

Write-Host "Starting OmniRoute ($OmniRouteBin) on http://$($env:OMNIROUTE_SERVER_HOST):$($env:PORT) (DATA_DIR=$($env:DATA_DIR), REQUIRE_API_KEY=$($env:REQUIRE_API_KEY))..."
& $OmniRouteBin --no-open
