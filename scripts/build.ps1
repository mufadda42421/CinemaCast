param(
  [switch]$SkipTests
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "== CinemaCast build =="

if (-not $SkipTests) {
  Write-Host "-- Running backend tests"
  python -m pytest tests -q
  if ($LASTEXITCODE -ne 0) { throw "Tests failed." }
}

Write-Host "-- Building mobile viewer"
Push-Location mobile
npm install --no-audit --no-fund
npm run build
if ($LASTEXITCODE -ne 0) { throw "Mobile build failed." }
Pop-Location

Write-Host "-- Building desktop frontend"
Push-Location desktop
npm install --no-audit --no-fund
npm run build
if ($LASTEXITCODE -ne 0) { throw "Desktop build failed." }
Pop-Location

Write-Host "-- Building backend sidecar with PyInstaller"
$static = Join-Path $root "backend\static"
$dist = Join-Path $root "desktop\src-tauri\binaries"
$work = Join-Path $root ".freebuff\pyinstaller-build"
$spec = Join-Path $root ".freebuff\pyinstaller-spec"
python -m PyInstaller --noconfirm --clean --onefile `
  --name "cinemacast-backend-x86_64-pc-windows-gnu" `
  --distpath $dist --workpath $work --specpath $spec --paths $root `
  --add-data "$static;static" `
  --collect-submodules uvicorn --collect-all reportlab `
  --hidden-import qrcode.image.pil --hidden-import backend.main `
  (Join-Path $root "backend\run.py")
if ($LASTEXITCODE -ne 0) { throw "PyInstaller build failed." }

Write-Host "-- Staging FFmpeg and FFprobe for the installer"
$tools = Join-Path $root "desktop\src-tauri\resources"
New-Item -ItemType Directory -Force -Path $tools | Out-Null
foreach ($tool in @("ffmpeg", "ffprobe")) {
  $cmd = Get-Command "$tool.exe" -ErrorAction SilentlyContinue
  if (-not $cmd) { throw "$tool.exe was not found on PATH. Install FFmpeg before building." }
  Copy-Item $cmd.Source (Join-Path $tools "$tool.exe") -Force
  Write-Host "   Copied $($cmd.Source)"
}

Write-Host "-- Building Tauri installer (NSIS)"
$mappedDrive = $null
if ($root -match " ") {
  # The GNU windres tool cannot handle a space in the target path. Map a spare
  # drive letter to the project so Cargo and windres see a space-free path.
  foreach ($letter in @("X", "Y", "Z", "W", "V")) {
    if (-not (Test-Path "${letter}:\")) {
      subst "${letter}:" $root
      if ($LASTEXITCODE -eq 0) { $mappedDrive = $letter; break }
    }
  }
  if ($mappedDrive) {
    $env:CARGO_TARGET_DIR = "${mappedDrive}:/desktop/src-tauri/target"
    Write-Host "   Project path contains a space; using subst ${mappedDrive}: and CARGO_TARGET_DIR=$($env:CARGO_TARGET_DIR)"
  } else {
    Write-Warning "No free drive letter for subst. If windres fails, build from a folder without spaces."
  }
}
try {
  Push-Location desktop
  npx tauri build
  if ($LASTEXITCODE -ne 0) { throw "Tauri build failed." }
  Pop-Location
} finally {
  if ($mappedDrive) { subst "${mappedDrive}:" /D | Out-Null }
  Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
}

Write-Host "Build complete. Installer: desktop\src-tauri\target\release\bundle\nsis\"
Write-Host "FFmpeg and FFprobe are bundled in the installer from desktop\src-tauri\resources."
