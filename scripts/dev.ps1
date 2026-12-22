param()
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "Starting CinemaCast in Tauri development mode."
Write-Host "The Rust shell starts 'python backend/run.py' from this project folder."
Write-Host "FFmpeg and FFprobe must be on PATH."

if (-not (Test-Path "mobile\dist") -and -not (Test-Path "backend\static\mobile\index.html")) {
  Write-Host "-- Building mobile viewer first"
  Push-Location mobile
  npm install --no-audit --no-fund
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "Mobile build failed." }
  Pop-Location
}

Push-Location desktop
npm install --no-audit --no-fund
npm run tauri dev
Pop-Location
