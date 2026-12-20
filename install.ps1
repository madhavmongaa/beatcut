$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/madhavmongaa/beatcut.git"
$InstallDir = Join-Path $env:LOCALAPPDATA "beatcut"

Write-Host "==> Installing beatcut..."

# 1. Ensure ffmpeg is available
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Host "==> Installing ffmpeg via winget..."
        winget install -e --id Gyan.FFmpeg --accept-source-agreements --accept-package-agreements
    } else {
        Write-Error "ffmpeg is required. Install it via 'winget install Gyan.FFmpeg' or https://ffmpeg.org, then re-run."
        exit 1
    }
}

# 2. Prefer uv tool install when available, otherwise use an isolated venv
if (Get-Command uv -ErrorAction SilentlyContinue) {
    Write-Host "==> Installing beatcut with uv..."
    uv tool install --force "git+$RepoUrl"
} else {
    $Py = $null
    foreach ($cand in @("py", "python", "python3")) {
        if (Get-Command $cand -ErrorAction SilentlyContinue) {
            $Py = $cand
            break
        }
    }
    if (-not $Py) {
        Write-Error "Python 3.10+ is required (https://python.org)."
        exit 1
    }
    Write-Host "==> Creating isolated environment in $InstallDir..."
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    & $Py -m venv (Join-Path $InstallDir "venv")
    $Pip = Join-Path $InstallDir "venv\Scripts\pip.exe"
    & $Pip install --upgrade pip | Out-Null
    & $Pip install --upgrade "git+$RepoUrl"

    $ScriptsDir = Join-Path $InstallDir "venv\Scripts"
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($UserPath -notlike "*$ScriptsDir*") {
        [Environment]::SetEnvironmentVariable("Path", "$UserPath;$ScriptsDir", "User")
        $env:Path += ";$ScriptsDir"
    }
}

Write-Host ""
Write-Host "beatcut is installed! Open a new terminal and run:"
Write-Host "  beatcut ui"
