$ErrorActionPreference = "Stop"

$WorkspaceRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $WorkspaceRoot ".aistudio2api-data"
$AuthDir = Join-Path $DataDir "auth"
$CacheDir = Join-Path $DataDir "cache"
$ConfigDir = Join-Path $DataDir "config"
$LocalAppDir = Join-Path $DataDir "localappdata"
$AppDataDir = Join-Path $DataDir "appdata"
$TmpDir = Join-Path $WorkspaceRoot ".tmp-runtime"

New-Item -ItemType Directory -Force -Path $DataDir, $AuthDir, $CacheDir, $ConfigDir, $LocalAppDir, $AppDataDir, $TmpDir | Out-Null

$EnvFile = Join-Path $DataDir ".env"
if (-not (Test-Path $EnvFile)) {
    "AUTO_START=true`nLISTEN_ADDR=127.0.0.1:2048`nFIRST_EVENT_TIMEOUT=15" | Set-Content $EnvFile -Encoding UTF8
}
Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
        $kv = $line -split '=', 2
        [Environment]::SetEnvironmentVariable($kv[0].Trim(), $kv[1].Trim(), "Process")
    }
}

$env:TEMP = $TmpDir
$env:TMP = $TmpDir
$env:XDG_CACHE_HOME = $CacheDir
$env:XDG_DATA_HOME = $DataDir
$env:XDG_CONFIG_HOME = $ConfigDir
$env:LOCALAPPDATA = $LocalAppDir
$env:APPDATA = $AppDataDir

$ExePath = Join-Path $WorkspaceRoot "tools\aistudio2api\aistudio2api.exe"
if (-not (Test-Path $ExePath)) {
    Write-Error "AIStudio2API binary not found at '$ExePath'."
    exit 1
}

Write-Host "Starting AIStudio2API on http://127.0.0.1:2048 (data=$DataDir)..."
Push-Location $DataDir
try {
    & $ExePath -listen "127.0.0.1:2048" -auth "auth" @args
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
