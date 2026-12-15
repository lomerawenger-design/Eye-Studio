<#
.SYNOPSIS
  Downloads the latest official llama.cpp Windows release (llama-server.exe + runtime DLLs)
  directly into .\engine\ so Eye Studio runs standalone without LM Studio or Ollama.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-engine.ps1
  powershell -ExecutionPolicy Bypass -File scripts\install-engine.ps1 -Backend cuda
  powershell -ExecutionPolicy Bypass -File scripts\install-engine.ps1 -Backend vulkan
  powershell -ExecutionPolicy Bypass -File scripts\install-engine.ps1 -Backend cpu
#>
param(
    [ValidateSet("auto", "cuda", "vulkan", "cpu")]
    [string]$Backend = "auto",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$engineDir = Join-Path $root "engine"
New-Item -ItemType Directory -Path $engineDir -Force | Out-Null

Write-Host ""
Write-Host "=== Eye Studio :: llama.cpp Engine Installer ===" -ForegroundColor Cyan

$driverCudaMajor = 0
if ($Backend -eq "auto" -or $Backend -eq "cuda") {
    $hasNvidia = $false
    try {
        $nvsmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
        if ($nvsmi) {
            $smiOut = (& nvidia-smi 2>$null) -join "`n"
            if ($LASTEXITCODE -eq 0) {
                $hasNvidia = $true
                if ($smiOut -match 'CUDA Version:\s*(\d+)\.') {
                    $driverCudaMajor = [int]$Matches[1]
                }
            }
        }
    } catch {}

    if ($Backend -eq "auto") {
        if ($hasNvidia) {
            Write-Host "NVIDIA GPU detected (CUDA $driverCudaMajor.x driver) -> selecting CUDA backend." -ForegroundColor Green
            $Backend = "cuda"
        } else {
            Write-Host "No NVIDIA GPU detected -> selecting Vulkan backend (works on AMD/Intel/NVIDIA)." -ForegroundColor Yellow
            $Backend = "vulkan"
        }
    }
}

Write-Host "Fetching latest Windows binary release from ggml-org/llama.cpp..."
$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15" -Headers @{ "User-Agent" = "EyeStudio-Installer" } -TimeoutSec 20

$release = $null
foreach ($rel in $releases) {
    $hasWin = $rel.assets | Where-Object { $_.name -match '^llama-.*-bin-win-(cuda-.*|vulkan|cpu)-x64\.zip$' } | Select-Object -First 1
    if ($hasWin) {
        $release = $rel
        break
    }
}
if (-not $release) {
    throw "Could not find a Windows binary release in the latest ggml-org/llama.cpp releases."
}

$assets = $release.assets
Write-Host "Found binary build: $($release.tag_name)" -ForegroundColor Cyan

$mainAsset = $null
$cudartAsset = $null

if ($Backend -eq "cuda") {
    $cudaAssets = $assets | Where-Object { $_.name -match '^llama-.*-bin-win-cuda-([\d.]+)-x64\.zip$' }
    if ($driverCudaMajor -ge 13) {
        $mainAsset = $cudaAssets | Sort-Object name -Descending | Select-Object -First 1
    } else {
        $mainAsset = $cudaAssets | Where-Object { $_.name -match 'cuda-12\.' } | Sort-Object name -Descending | Select-Object -First 1
        if (-not $mainAsset) { $mainAsset = $cudaAssets | Sort-Object name | Select-Object -First 1 }
    }
    if ($mainAsset -and $mainAsset.name -match 'cuda-([\d.]+)-x64') {
        $cuVer = $Matches[1]
        $cudartAsset = $assets | Where-Object { $_.name -like "cudart-llama-bin-win-cuda-$cuVer-x64.zip" } | Select-Object -First 1
    }
} elseif ($Backend -eq "vulkan") {
    $mainAsset = $assets | Where-Object { $_.name -match '^llama-.*-bin-win-vulkan-x64\.zip$' } | Select-Object -First 1
} else {
    $mainAsset = $assets | Where-Object { $_.name -match '^llama-.*-bin-win-cpu-x64\.zip$' } | Select-Object -First 1
}

if (-not $mainAsset) {
    throw "Could not find a matching Windows $Backend asset in release $($release.tag_name)."
}

$toDownload = @($mainAsset)
if ($cudartAsset) { $toDownload += $cudartAsset }

if ($DryRun) {
    foreach ($a in $toDownload) {
        Write-Host "[DryRun] Would download: $($a.name) ($([math]::Round($a.size/1MB,1)) MB)" -ForegroundColor Green
    }
    exit 0
}

$tmpDir = Join-Path $env:TEMP ("eyestudio_engine_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
    foreach ($a in $toDownload) {
        $zipPath = Join-Path $tmpDir $a.name
        $mb = [math]::Round($a.size / 1MB, 1)
        Write-Host "Downloading $($a.name) ($mb MB)..." -ForegroundColor White
        Invoke-WebRequest -Uri $a.browser_download_url -OutFile $zipPath -UseBasicParsing
        Write-Host "Extracting $($a.name) into $engineDir..."
        Expand-Archive -Path $zipPath -DestinationPath $engineDir -Force
    }

    if (Test-Path (Join-Path $engineDir "llama-server.exe")) {
        Write-Host "`nDone! llama-server.exe is ready in $engineDir" -ForegroundColor Green
    } else {
        Write-Warning "Extraction finished, but llama-server.exe was not found at the root of $engineDir."
    }
} finally {
    Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
