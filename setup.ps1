<#
.SYNOPSIS
    Portable Windows setup script for the OmniRoute Brain stack.
.DESCRIPTION
    Verifies prerequisites, initializes .orchestrator/ directories non-destructively,
    upserts the brain-orchestrator MCP server into %USERPROFILE%\.gemini\config\mcp_config.json,
    syncs SKILL.md with SHA-256 verification, and optionally launches start.bat.
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$NoStart,
    [string]$ToolsDir,
    [string]$AIStudio2ApiUrl,
    [string]$GeminiWeb2ApiUrl
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Step {
    param([string]$Message)
    Write-Host "[setup] $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "[ok]    $Message" -ForegroundColor Green
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[warn]  $Message" -ForegroundColor Yellow
}

function Write-Dry {
    param([string]$Message)
    Write-Host "[dry]   $Message" -ForegroundColor Magenta
}

function ConvertTo-OrderedHashtable {
    param([AllowNull()]$InputObject)

    if ($null -eq $InputObject) {
        return $null
    }

    if ($InputObject -is [System.Collections.IDictionary]) {
        $result = [ordered]@{}
        foreach ($key in $InputObject.Keys) {
            $result[$key] = ConvertTo-OrderedHashtable -InputObject $InputObject[$key]
        }
        return $result
    }

    if ($InputObject -is [System.Management.Automation.PSCustomObject]) {
        $result = [ordered]@{}
        foreach ($prop in $InputObject.PSObject.Properties) {
            $result[$prop.Name] = ConvertTo-OrderedHashtable -InputObject $prop.Value
        }
        return $result
    }

    if (($InputObject -is [System.Collections.IEnumerable]) -and -not ($InputObject -is [string])) {
        $list = New-Object System.Collections.ArrayList
        foreach ($item in $InputObject) {
            [void]$list.Add((ConvertTo-OrderedHashtable -InputObject $item))
        }
        return ,$list.ToArray()
    }

    return $InputObject
}

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

try {
    if ([string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        throw "Unable to resolve repository root from PSScriptRoot."
    }

    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        throw "USERPROFILE environment variable is not set."
    }

    $RepoRoot = (Resolve-Path -LiteralPath $PSScriptRoot).Path
    $UserProfile = $env:USERPROFILE

    Write-Step "Repository root: $RepoRoot"
    if ($DryRun) {
        Write-Dry "Dry-run mode enabled. No files or directories will be modified."
    }

    # 1. Prerequisite checks
    Write-Step "Checking prerequisites..."
    $missingRequired = New-Object System.Collections.Generic.List[string]

    $bunCmd = Get-Command bun -ErrorAction SilentlyContinue
    $bunPath = $null
    if ($null -ne $bunCmd) {
        $bunPath = $bunCmd.Source
        $bunVersion = (& $bunPath --version 2>$null | Select-Object -First 1)
        Write-Ok "bun found: $bunPath ($bunVersion)"
    } else {
        Write-Warn "bun not found in PATH."
        $missingRequired.Add("bun")
        $bunPath = "bun"
    }

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($null -ne $nodeCmd) {
        $nodeVersion = (& $nodeCmd.Source --version 2>$null | Select-Object -First 1)
        Write-Ok "node found: $($nodeCmd.Source) ($nodeVersion)"
    } else {
        Write-Warn "node not found in PATH."
        $missingRequired.Add("node")
    }

    if ($missingRequired.Count -gt 0 -and -not $DryRun) {
        throw "Missing required runtime(s): $($missingRequired -join ', '). Install them and re-run setup."
    }

    $tmpRuntimeDir = Join-Path $RepoRoot ".tmp-runtime"

    # 1a. Ensure local OmniRoute CLI (omniroute@3.8.54) is installed under tools/omniroute
    $omnirouteDir = Join-Path $RepoRoot "tools\omniroute"
    $omnirouteBin = Join-Path $omnirouteDir "node_modules\.bin\omniroute.cmd"
    if (Test-Path -LiteralPath $omnirouteBin) {
        Write-Ok "Found tools/omniroute/node_modules/.bin/omniroute.cmd"
    } elseif ($DryRun) {
        Write-Dry "Would auto-install omniroute@3.8.54 into $omnirouteDir via bun add --cwd (BUN_INSTALL_CACHE_DIR/TEMP/TMP pinned to $tmpRuntimeDir)"
    } else {
        $bunCacheDir = Join-Path $tmpRuntimeDir "bun-cache"
        foreach ($dir in @($omnirouteDir, $tmpRuntimeDir, $bunCacheDir)) {
            if (-not (Test-Path -LiteralPath $dir)) {
                New-Item -ItemType Directory -Path $dir -Force | Out-Null
            }
        }

        Write-Step "Installing omniroute@3.8.54 into $omnirouteDir via bun (cache/temp pinned to $tmpRuntimeDir)..."
        $prevBunCache = $env:BUN_INSTALL_CACHE_DIR
        $prevTemp = $env:TEMP
        $prevTmp = $env:TMP
        try {
            $env:BUN_INSTALL_CACHE_DIR = $bunCacheDir
            $env:TEMP = $tmpRuntimeDir
            $env:TMP = $tmpRuntimeDir
            & bun add --cwd $omnirouteDir omniroute@3.8.54
            if ($LASTEXITCODE -ne 0) {
                throw "bun add omniroute@3.8.54 failed with exit code $LASTEXITCODE."
            }
        } finally {
            $env:BUN_INSTALL_CACHE_DIR = $prevBunCache
            $env:TEMP = $prevTemp
            $env:TMP = $prevTmp
        }

        if (-not (Test-Path -LiteralPath $omnirouteBin)) {
            throw "omniroute@3.8.54 install completed, but $omnirouteBin was not found."
        }
        Write-Ok "Installed omniroute@3.8.54 at $omnirouteBin"
    }

    # 1b. Check web provider binaries (optional copy from -ToolsDir or download from GitHub release URLs)
    $providerBins = @(
        @{
            Label   = "tools/aistudio2api/aistudio2api.exe"
            ExeName = "aistudio2api.exe"
            SubDir  = "aistudio2api"
            Path    = (Join-Path $RepoRoot "tools\aistudio2api\aistudio2api.exe")
            Url     = $AIStudio2ApiUrl
            Hint    = "Download AIStudio2API v0.3.16 (aistudio2api.exe) and place it at tools\aistudio2api\aistudio2api.exe (or pass -ToolsDir <dir> / -AIStudio2ApiUrl <url>)."
        },
        @{
            Label   = "tools/gemini-web2api/gemini-web2api-go.exe"
            ExeName = "gemini-web2api-go.exe"
            SubDir  = "gemini-web2api"
            Path    = (Join-Path $RepoRoot "tools\gemini-web2api\gemini-web2api-go.exe")
            Url     = $GeminiWeb2ApiUrl
            Hint    = "Download gemini-web2api-go v4.33.1 (gemini-web2api-go.exe) and place it at tools\gemini-web2api\gemini-web2api-go.exe (or pass -ToolsDir <dir> / -GeminiWeb2ApiUrl <url>)."
        }
    )

    foreach ($bin in $providerBins) {
        if (Test-Path -LiteralPath $bin.Path) {
            Write-Ok "Found $($bin.Label)"
            continue
        }

        $resolvedFromToolsDir = $null
        if (-not [string]::IsNullOrWhiteSpace($ToolsDir)) {
            $candidates = @(
                (Join-Path $ToolsDir $bin.ExeName),
                (Join-Path $ToolsDir (Join-Path $bin.SubDir $bin.ExeName))
            )
            foreach ($cand in $candidates) {
                if (Test-Path -LiteralPath $cand) {
                    $resolvedFromToolsDir = $cand
                    break
                }
            }
        }

        if ($null -ne $resolvedFromToolsDir) {
            if ($DryRun) {
                Write-Dry "Would copy $($bin.ExeName) from $resolvedFromToolsDir to $($bin.Path)"
            } else {
                $targetDir = Split-Path -Parent $bin.Path
                if (-not (Test-Path -LiteralPath $targetDir)) {
                    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
                }
                Copy-Item -LiteralPath $resolvedFromToolsDir -Destination $bin.Path -Force
                Write-Ok "Copied $($bin.Label) from $resolvedFromToolsDir"
            }
        } elseif (-not [string]::IsNullOrWhiteSpace($bin.Url)) {
            if ($DryRun) {
                Write-Dry "Would download $($bin.ExeName) from $($bin.Url) to $($bin.Path)"
            } else {
                $targetDir = Split-Path -Parent $bin.Path
                foreach ($dir in @($targetDir, $tmpRuntimeDir)) {
                    if (-not (Test-Path -LiteralPath $dir)) {
                        New-Item -ItemType Directory -Path $dir -Force | Out-Null
                    }
                }
                Write-Step "Downloading $($bin.ExeName) from $($bin.Url)..."
                if ($bin.Url -match '\.zip(\?|$)') {
                    $tmpZip = Join-Path $tmpRuntimeDir "$($bin.SubDir)-download.zip"
                    $tmpExtract = Join-Path $tmpRuntimeDir "$($bin.SubDir)-extract"
                    try {
                        Invoke-WebRequest -Uri $bin.Url -OutFile $tmpZip -UseBasicParsing
                        if (Test-Path -LiteralPath $tmpExtract) {
                            Remove-Item -LiteralPath $tmpExtract -Recurse -Force
                        }
                        Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpExtract -Force
                        $matchedExe = @(Get-ChildItem -Path $tmpExtract -Filter $bin.ExeName -Recurse -File | Select-Object -First 1)
                        if ($matchedExe.Count -eq 0) {
                            throw "Archive from $($bin.Url) did not contain $($bin.ExeName)."
                        }
                        Copy-Item -LiteralPath $matchedExe[0].FullName -Destination $bin.Path -Force
                    } finally {
                        if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
                        if (Test-Path -LiteralPath $tmpExtract) { Remove-Item -LiteralPath $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue }
                    }
                } else {
                    Invoke-WebRequest -Uri $bin.Url -OutFile $bin.Path -UseBasicParsing
                }
                Write-Ok "Downloaded $($bin.Label) from $($bin.Url)"
            }
        } else {
            Write-Warn "Missing $($bin.Label) - $($bin.Hint)"
        }
    }

    # 2. Ensure .orchestrator/ and .orchestrator/history/ exist without overwriting existing files
    Write-Step "Checking .orchestrator workspace directories..."
    $orchestratorDir = Join-Path $RepoRoot ".orchestrator"
    $orchestratorHistoryDir = Join-Path $orchestratorDir "history"

    foreach ($dir in @($orchestratorDir, $orchestratorHistoryDir)) {
        if (Test-Path -LiteralPath $dir) {
            Write-Ok "Directory exists: $dir"
        } elseif ($DryRun) {
            Write-Dry "Would create directory: $dir"
        } else {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
            Write-Ok "Created directory: $dir"
        }
    }

    foreach ($stateFile in @("MEMORY.md", "HANDOUT.md", "NEXT_TASK.md")) {
        $statePath = Join-Path $orchestratorDir $stateFile
        if (Test-Path -LiteralPath $statePath) {
            Write-Ok "Preserving existing $stateFile"
        }
    }

    # 3. Non-destructively upsert mcpServers["brain-orchestrator"] in %USERPROFILE%\.gemini\config\mcp_config.json
    Write-Step "Configuring global MCP entry (brain-orchestrator)..."
    $geminiConfigDir = Join-Path $UserProfile ".gemini\config"
    $mcpConfigPath = Join-Path $geminiConfigDir "mcp_config.json"
    $tmpRuntimeDir = Join-Path $RepoRoot ".tmp-runtime"
    $backupPath = Join-Path $tmpRuntimeDir "mcp_config.backup.json"

    $brainMcpScript = Join-Path $RepoRoot "scripts\brain-mcp.ts"
    if (-not (Test-Path -LiteralPath $brainMcpScript)) {
        Write-Warn "scripts/brain-mcp.ts not found at $brainMcpScript"
    }

    $bridgePath = Join-Path $RepoRoot ".omniroute-data\mcp-bridge.json"

    $brainServerEntry = [ordered]@{
        command = $bunPath
        args    = @("run", $brainMcpScript)
        env     = [ordered]@{
            OMNIROUTE_BASE_URL    = "[http://127.0.0.1:20128/v1](http://127.0.0.1:20128/v1)"
            OMNIROUTE_MODEL       = "brain-combo"
            OMNIROUTE_BRIDGE_PATH = $bridgePath
        }
    }

    $configObj = [ordered]@{}
    if (Test-Path -LiteralPath $mcpConfigPath) {
        $rawConfig = [System.IO.File]::ReadAllText($mcpConfigPath)
        if (-not [string]::IsNullOrWhiteSpace($rawConfig)) {
            try {
                $parsed = $rawConfig | ConvertFrom-Json
                $configObj = ConvertTo-OrderedHashtable -InputObject $parsed
                if (-not ($configObj -is [System.Collections.IDictionary])) {
                    throw "Top-level JSON value in $mcpConfigPath must be an object."
                }
            } catch {
                throw "Failed to parse existing MCP config at $mcpConfigPath : $($_.Exception.Message)"
            }
        }
    }

    if (-not $configObj.Contains("mcpServers") -or -not ($configObj["mcpServers"] -is [System.Collections.IDictionary])) {
        $configObj["mcpServers"] = [ordered]@{}
    }

    $preservedServers = @($configObj["mcpServers"].Keys | Where-Object { $_ -ne "brain-orchestrator" })
    $configObj["mcpServers"]["brain-orchestrator"] = $brainServerEntry

    $serializedConfig = ($configObj | ConvertTo-Json -Depth 20) + [Environment]::NewLine

    if ($DryRun) {
        if (-not (Test-Path -LiteralPath $geminiConfigDir)) {
            Write-Dry "Would create directory: $geminiConfigDir"
        }
        if (Test-Path -LiteralPath $mcpConfigPath) {
            Write-Dry "Would back up existing $mcpConfigPath to $backupPath"
        }
        Write-Dry "Would upsert mcpServers['brain-orchestrator'] in $mcpConfigPath (preserving $($preservedServers.Count) other server(s))"
        Write-Dry "  command: $bunPath"
        Write-Dry "  args:    run $brainMcpScript"
        Write-Dry "  bridge:  $bridgePath"
    } else {
        if (-not (Test-Path -LiteralPath $geminiConfigDir)) {
            New-Item -ItemType Directory -Path $geminiConfigDir -Force | Out-Null
            Write-Ok "Created directory: $geminiConfigDir"
        }

        if (Test-Path -LiteralPath $mcpConfigPath) {
            if (-not (Test-Path -LiteralPath $tmpRuntimeDir)) {
                New-Item -ItemType Directory -Path $tmpRuntimeDir -Force | Out-Null
            }
            Copy-Item -LiteralPath $mcpConfigPath -Destination $backupPath -Force
            Write-Ok "Backed up existing MCP config to $backupPath"
        }

        Write-Utf8NoBom -Path $mcpConfigPath -Content $serializedConfig
        Write-Ok "Upserted mcpServers['brain-orchestrator'] in $mcpConfigPath (preserved $($preservedServers.Count) other server(s))"
    }

    # 4. Sync .agents\skills\brain-orchestrator\SKILL.md to global skills dir & verify SHA-256 parity
    Write-Step "Syncing brain-orchestrator SKILL.md..."
    $skillSource = Join-Path $RepoRoot ".agents\skills\brain-orchestrator\SKILL.md"
    $skillDestDir = Join-Path $UserProfile ".gemini\config\skills\brain-orchestrator"
    $skillDest = Join-Path $skillDestDir "SKILL.md"

    if (-not (Test-Path -LiteralPath $skillSource)) {
        if ($DryRun) {
            Write-Warn "Source SKILL.md not found at $skillSource"
        } else {
            throw "Source SKILL.md not found at $skillSource"
        }
    } else {
        $srcHash = (Get-FileHash -LiteralPath $skillSource -Algorithm SHA256).Hash

        if ($DryRun) {
            if (Test-Path -LiteralPath $skillDest) {
                $dstHash = (Get-FileHash -LiteralPath $skillDest -Algorithm SHA256).Hash
                if ($srcHash -eq $dstHash) {
                    Write-Dry "SKILL.md is already in sync (SHA-256: $srcHash)"
                } else {
                    Write-Dry "Would copy $skillSource -> $skillDest (source SHA-256: $srcHash, dest SHA-256: $dstHash)"
                }
            } else {
                Write-Dry "Would create $skillDestDir and copy $skillSource -> $skillDest (SHA-256: $srcHash)"
            }
        } else {
            if (-not (Test-Path -LiteralPath $skillDestDir)) {
                New-Item -ItemType Directory -Path $skillDestDir -Force | Out-Null
            }
            Copy-Item -LiteralPath $skillSource -Destination $skillDest -Force
            $dstHash = (Get-FileHash -LiteralPath $skillDest -Algorithm SHA256).Hash
            if ($srcHash -ne $dstHash) {
                throw "SHA-256 verification failed for SKILL.md (source: $srcHash, dest: $dstHash)"
            }
            Write-Ok "Synced SKILL.md to $skillDest (SHA-256 verified: $dstHash)"
        }
    }

    # 5. Launch start.bat unless -NoStart or -DryRun
    $startBat = Join-Path $RepoRoot "start.bat"
    if ($DryRun) {
        if ($NoStart) {
            Write-Dry "Skipping start.bat launch (-NoStart specified)."
        } else {
            Write-Dry "Would launch $startBat and open control panel at [http://127.0.0.1:20129](http://127.0.0.1:20129)"
        }
        Write-Ok "Dry run complete. No changes were made."
    } elseif ($NoStart) {
        Write-Step "Skipping start.bat launch (-NoStart specified)."
        Write-Ok "Setup complete. Run start.bat when ready (Control Panel: [http://127.0.0.1:20129](http://127.0.0.1:20129))."
    } else {
        if (-not (Test-Path -LiteralPath $startBat)) {
            throw "start.bat not found at $startBat"
        }
        Write-Step "Launching start.bat..."
        Start-Process -FilePath $startBat -WorkingDirectory $RepoRoot
        Write-Ok "Setup complete. Control Panel: [http://127.0.0.1:20129](http://127.0.0.1:20129)"
    }

    exit 0
} catch {
    Write-Host "[error] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
