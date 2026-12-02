#Requires -Version 5.1
<#
.SYNOPSIS
    One-line bootstrapper for Antigravity Brain Orchestrator on Windows.
.DESCRIPTION
    Usage:
        irm https://raw.githubusercontent.com/evinelias/antigravity-brain/main/install.ps1 | iex

    Override the target directory with $env:ANTIGRAVITY_BRAIN_DIR before running.
#>

$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/evinelias/antigravity-brain.git"
$InstallDir = if (-not [string]::IsNullOrWhiteSpace($env:ANTIGRAVITY_BRAIN_DIR)) {
    $env:ANTIGRAVITY_BRAIN_DIR.Trim()
} else {
    Join-Path $env:USERPROFILE "antigravity-brain"
}

function Write-Step {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host "[antigravity-brain] $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host "[antigravity-brain] $Message" -ForegroundColor Green
}

function Write-Fail {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host "[antigravity-brain] ERROR: $Message" -ForegroundColor Red
}

function Test-CommandExists {
    param([Parameter(Mandatory = $true)][string]$Name)
    return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Refresh-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $bunBin = Join-Path $env:USERPROFILE ".bun\bin"
    $segments = @($machinePath, $userPath, $bunBin) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $env:Path = ($segments -join ";")
}

function Ensure-WingetTool {
    param(
        [Parameter(Mandatory = $true)][string]$CommandName,
        [Parameter(Mandatory = $true)][string]$DisplayName,
        [Parameter(Mandatory = $true)][string]$WingetId,
        [Parameter(Mandatory = $true)][string]$DownloadUrl
    )

    if (Test-CommandExists $CommandName) {
        Write-Ok "$DisplayName detected."
        return
    }

    if (-not (Test-CommandExists "winget")) {
        Write-Fail "$DisplayName is required but was not found, and winget is unavailable. Install $DisplayName from $DownloadUrl and re-run this installer."
        exit 1
    }

    Write-Step "$DisplayName not found. Installing via winget ($WingetId)..."
    & winget install --id $WingetId --exact --source winget --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "Failed to install $DisplayName via winget (exit code $LASTEXITCODE). Install it manually from $DownloadUrl and re-run."
        exit 1
    }

    Refresh-SessionPath
    if (-not (Test-CommandExists $CommandName)) {
        Write-Fail "$DisplayName was installed, but '$CommandName' is not yet available in this session PATH. Open a new PowerShell window and re-run this installer."
        exit 1
    }

    Write-Ok "$DisplayName installed."
}

Write-Step "Starting Antigravity Brain installer..."
Write-Step "Install directory: $InstallDir"

# 1. Ensure Git and Node.js
Ensure-WingetTool -CommandName "git" -DisplayName "Git" -WingetId "Git.Git" -DownloadUrl "https://git-scm.com/download/win"
Ensure-WingetTool -CommandName "node" -DisplayName "Node.js" -WingetId "OpenJS.NodeJS.LTS" -DownloadUrl "https://nodejs.org/"

# 2. Ensure Bun
if (Test-CommandExists "bun") {
    Write-Ok "Bun detected."
} else {
    Write-Step "Bun not found. Installing via https://bun.sh/install.ps1..."
    try {
        Invoke-RestMethod "https://bun.sh/install.ps1" | Invoke-Expression
    } catch {
        Write-Fail "Failed to install Bun: $($_.Exception.Message)"
        exit 1
    }

    Refresh-SessionPath
    if (-not (Test-CommandExists "bun")) {
        Write-Fail "Bun installation completed, but 'bun' is not on PATH. Open a new PowerShell window and re-run this installer."
        exit 1
    }
    Write-Ok "Bun installed."
}

# 3. Clone or update repository
if (Test-Path (Join-Path $InstallDir ".git")) {
    Write-Step "Existing repository found. Pulling latest changes..."
    & git -C $InstallDir pull --ff-only
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "git pull --ff-only failed in '$InstallDir' (exit code $LASTEXITCODE)."
        exit 1
    }
    Write-Ok "Repository updated."
} elseif (Test-Path $InstallDir) {
    $existing = Get-ChildItem -Path $InstallDir -Force -ErrorAction SilentlyContinue
    if ($existing -and $existing.Count -gt 0) {
        Write-Fail "Directory '$InstallDir' already exists and is not a git repository. Set `$env:ANTIGRAVITY_BRAIN_DIR to a new path or empty the folder."
        exit 1
    }
    Write-Step "Cloning $RepoUrl into $InstallDir..."
    & git clone $RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "git clone failed (exit code $LASTEXITCODE)."
        exit 1
    }
    Write-Ok "Repository cloned."
} else {
    Write-Step "Cloning $RepoUrl into $InstallDir..."
    & git clone $RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "git clone failed (exit code $LASTEXITCODE)."
        exit 1
    }
    Write-Ok "Repository cloned."
}

# 4. Install dependencies and run setup
Push-Location $InstallDir
try {
    Write-Step "Installing dependencies (bun install)..."
    & bun install
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "bun install failed (exit code $LASTEXITCODE)."
        exit 1
    }

    Write-Step "Running universal setup (bun run setup)..."
    & bun run setup
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "bun run setup failed (exit code $LASTEXITCODE)."
        exit 1
    }

    Write-Ok "Antigravity Brain installation complete!"
} finally {
    Pop-Location
}
