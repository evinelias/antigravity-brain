$ErrorActionPreference = "Stop"

$WorkspaceRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $WorkspaceRoot ".gemini-web2api-data"
$ConfigPath = Join-Path $DataDir "config.json"
$TmpDir = Join-Path $WorkspaceRoot ".tmp-runtime"

New-Item -ItemType Directory -Force -Path $DataDir, $TmpDir | Out-Null

$env:TEMP = $TmpDir
$env:TMP = $TmpDir

$ExePath = Join-Path $WorkspaceRoot "tools\gemini-web2api\gemini-web2api-go.exe"
if (-not (Test-Path $ExePath)) {
    Write-Error "gemini-web2api-go binary not found at '$ExePath'."
    exit 1
}

if (-not (Test-Path $ConfigPath)) {
    Write-Error "Config not found at '$ConfigPath'. Generate .gemini-web2api-data\config.json first."
    exit 1
}

Write-Host "Starting gemini-web2api-go on http://127.0.0.1:8083 (config=$ConfigPath)..."
Push-Location $DataDir
try {
    & $ExePath -config "config.json" @args
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
