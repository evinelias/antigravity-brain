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

Push-Location $DataDir
try {
    & $ExePath @args
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
