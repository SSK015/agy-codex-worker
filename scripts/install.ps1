<#
.SYNOPSIS
  Install or update the Codex Desktop Worker plugin into Antigravity (~/.gemini/config/plugins/codex-desktop-worker).

.DESCRIPTION
  Copies only the runtime plugin files (plugin.json, mcp_config.json, assets/logo.svg, rules/, skills/, server/)
  into your Antigravity user plugins directory without touching your runtime plugin data
  (~/.gemini/antigravity/plugin_data/codex-desktop-worker).

.PARAMETER TargetDir
  Optional custom plugin install directory. Defaults to "$HOME\.gemini\config\plugins\codex-desktop-worker".

.PARAMETER SkipValidate
  Skip running `agy plugin validate` after installation.
#>
[CmdletBinding()]
param(
  [string]$TargetDir = (Join-Path $HOME '.gemini\config\plugins\codex-desktop-worker'),
  [switch]$SkipValidate
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')

# Check Node.js >= 22
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw 'Node.js 22+ is required on PATH. Install from https://nodejs.org/ and re-run.'
}
$nodeVersion = (& node -v).Trim()
$major = [int](($nodeVersion -replace '^v', '').Split('.')[0])
if ($major -lt 22) {
  throw "Node.js 22+ is required (found $nodeVersion)."
}

# Ensure prebuilt dashboard exists
$dashboardPath = Join-Path $RepoRoot 'server\ui\dashboard.html'
if (-not (Test-Path $dashboardPath)) {
  throw "Missing $dashboardPath. Run 'npm install && npm run build:ui' first."
}

Write-Host "Installing codex-desktop-worker to: $TargetDir" -ForegroundColor Cyan

New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'assets') | Out-Null

# Copy top-level plugin files
Copy-Item -Path (Join-Path $RepoRoot 'plugin.json') -Destination (Join-Path $TargetDir 'plugin.json') -Force
Copy-Item -Path (Join-Path $RepoRoot 'mcp_config.json') -Destination (Join-Path $TargetDir 'mcp_config.json') -Force
Copy-Item -Path (Join-Path $RepoRoot 'README.md') -Destination (Join-Path $TargetDir 'README.md') -Force
Copy-Item -Path (Join-Path $RepoRoot 'LICENSE') -Destination (Join-Path $TargetDir 'LICENSE') -Force
Copy-Item -Path (Join-Path $RepoRoot 'NOTICE.md') -Destination (Join-Path $TargetDir 'NOTICE.md') -Force
Copy-Item -Path (Join-Path $RepoRoot 'assets\logo.svg') -Destination (Join-Path $TargetDir 'assets\logo.svg') -Force

# Sync runtime directories cleanly
foreach ($dir in @('rules', 'skills', 'server')) {
  $srcDir = Join-Path $RepoRoot $dir
  $dstDir = Join-Path $TargetDir $dir
  if (Test-Path $dstDir) {
    Remove-Item -Path $dstDir -Recurse -Force
  }
  Copy-Item -Path $srcDir -Destination $dstDir -Recurse -Force
}

Write-Host 'Files synced successfully.' -ForegroundColor Green

if (-not $SkipValidate) {
  $agyCmd = Get-Command agy -ErrorAction SilentlyContinue
  if ($agyCmd) {
    Write-Host 'Running agy plugin validate --strict ...' -ForegroundColor Cyan
    & agy plugin validate $TargetDir --strict
    if ($LASTEXITCODE -ne 0) {
      throw "agy plugin validate failed with exit code $LASTEXITCODE"
    }
  } else {
    Write-Warning "Antigravity CLI ('agy') was not found on PATH; skipping plugin validation. Make sure 'agy' is installed and signed in for Gemini Desk."
  }
}

Write-Host ''
Write-Host 'Done! Next steps:' -ForegroundColor Green
Write-Host '  1. Make sure Codex Desktop (Windows) is running and signed in.'
Write-Host '  2. Make sure Antigravity CLI (agy) is signed in (run `agy` once in a terminal if needed).'
Write-Host '  3. Open Antigravity -> refresh MCP Servers (or restart if updating) -> open "Codex Tasks" from the sidebar or side pane "+" menu.'
