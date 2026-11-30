<#
  Creates a "Folio" shortcut on your desktop (and in the Start menu).

  Run from the folio folder:
    powershell -ExecutionPolicy Bypass -File desktop\create-shortcut.ps1

  The first run installs dependencies and builds the interface (needs Node.js 22.13+).
  The shortcut starts Node.js directly (a signed program, so Smart App Control allows it),
  runs the Folio server in a minimised window and opens Folio in an Edge/Chrome app window.
  Clicking it again while Folio is running just opens the window.
#>
param([switch]$NoStartMenu)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Host 'Node.js was not found. Install Node.js 22 LTS or newer from https://nodejs.org/ and run this script again.' -ForegroundColor Red
  exit 1
}
$version = (& $node -p 'process.versions.node')
$parts = $version.Split('.') | ForEach-Object { [int]$_ }
if ($parts[0] -lt 22 -or ($parts[0] -eq 22 -and $parts[1] -lt 13)) {
  Write-Host "Folio needs Node.js 22.13 or newer (found $version)." -ForegroundColor Red
  exit 1
}

if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  Write-Host 'Installing dependencies (first run only)...'
  npm install
  if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
}
if (-not (Test-Path (Join-Path $root 'packages\web\dist\index.html'))) {
  Write-Host 'Building the interface (first run only)...'
  npm run build:web
  if ($LASTEXITCODE -ne 0) { throw 'Building the interface failed' }
}

$shell = New-Object -ComObject WScript.Shell
function New-FolioShortcut([string]$path) {
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath = $node
  $lnk.Arguments = '--disable-warning=ExperimentalWarning --import tsx packages\server\src\main.ts --open'
  $lnk.WorkingDirectory = $root
  $lnk.WindowStyle = 7   # minimised: the server keeps running in this window; close it to stop Folio
  $lnk.IconLocation = (Join-Path $root 'desktop\folio.ico')
  $lnk.Description = 'Folio light novel reader'
  $lnk.Save()
  Write-Host "Created $path"
}

New-FolioShortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Folio.lnk')
if (-not $NoStartMenu) {
  New-FolioShortcut (Join-Path ([Environment]::GetFolderPath('Programs')) 'Folio.lnk')
}
Write-Host 'Done. Double-click "Folio" on your desktop to start reading.' -ForegroundColor Green
