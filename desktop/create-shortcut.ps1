<#
  Sets Folio up as a web app on this Windows PC and creates a "Folio" shortcut on the desktop
  (and in the Start menu).

  Run from the Folio folder:
    powershell -ExecutionPolicy Bypass -File desktop\create-shortcut.ps1

  Options:
    -Startup      also start Folio (minimised) when you sign in to Windows, so your phone can
                  always reach it while the PC is on
    -LocalOnly    only this PC can open Folio (no phone access)
    -NoStartMenu  skip the Start menu shortcut

  What the shortcut does: starts Node.js directly (a signed program, so Smart App Control allows
  it), runs the Folio server in a minimised window and opens Folio in an Edge/Chrome app window.
  Clicking it again while Folio is running just opens the window. Close the minimised window to
  stop Folio.

  Re-run this script after updating Folio (git pull): it reinstalls and rebuilds when needed.
#>
param([switch]$NoStartMenu, [switch]$LocalOnly, [switch]$Startup)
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

# Install and build on first run, and again whenever the code changed (e.g. after git pull).
$marker = Join-Path $root 'data\.built-version'
$current = ''
try { $current = (git -C $root rev-parse HEAD 2>$null) } catch { $current = '' }
if (-not $current) { $current = (Get-Item (Join-Path $root 'package-lock.json')).LastWriteTimeUtc.Ticks.ToString() }
$built = if (Test-Path $marker) { Get-Content $marker -Raw } else { '' }
if (-not (Test-Path (Join-Path $root 'node_modules')) -or -not (Test-Path (Join-Path $root 'packages\web\dist\index.html')) -or $built.Trim() -ne $current.Trim()) {
  Write-Host 'Installing dependencies...'
  npm install
  if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
  Write-Host 'Building the interface...'
  npm run build:web
  if ($LASTEXITCODE -ne 0) { throw 'Building the interface failed' }
  New-Item -ItemType Directory -Force -Path (Split-Path $marker) | Out-Null
  Set-Content -Path $marker -Value $current
}

if (-not $LocalOnly) {
  # Phones need a password before they can sign in. Ask for one the first time.
  $hasPassword = (& $node --disable-warning=ExperimentalWarning --import tsx -e "import('./packages/core/src/node.ts').then(({ openNodeDatabase }) => { const db = openNodeDatabase('data/folio.db'); const r = db.get('SELECT 1 AS ok FROM auth WHERE id = 1'); db.close(); console.log(r ? 'yes' : 'no'); })" 2>$null)
  if ("$hasPassword".Trim() -ne 'yes') {
    Write-Host ''
    Write-Host 'Choose a password for Folio. You will type it once on your phone; this PC can stay signed in.' -ForegroundColor Cyan
    npm run --silent password
    if ($LASTEXITCODE -ne 0) { throw 'Setting the password failed' }
  }
}

$hostArg = if ($LocalOnly) { '' } else { ' --host 0.0.0.0' }
$arguments = "--disable-warning=ExperimentalWarning --import tsx packages\server\src\main.ts$hostArg --open"

$shell = New-Object -ComObject WScript.Shell
function New-FolioShortcut([string]$path, [string]$args) {
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath = $node
  $lnk.Arguments = $args
  $lnk.WorkingDirectory = $root
  $lnk.WindowStyle = 7   # minimised: the server keeps running in this window; close it to stop Folio
  $lnk.IconLocation = (Join-Path $root 'desktop\folio.ico')
  $lnk.Description = 'Folio light novel reader'
  $lnk.Save()
  Write-Host "Created $path"
}

New-FolioShortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Folio.lnk') $arguments
if (-not $NoStartMenu) {
  New-FolioShortcut (Join-Path ([Environment]::GetFolderPath('Programs')) 'Folio.lnk') $arguments
}
$startupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'Folio.lnk'
if ($Startup) {
  # Start the server at sign-in without opening a window.
  New-FolioShortcut $startupLink ($arguments -replace ' --open$', '')
} elseif (Test-Path $startupLink) {
  Remove-Item $startupLink
  Write-Host 'Removed the start-with-Windows shortcut.'
}

Write-Host ''
Write-Host 'Done. Double-click "Folio" on your desktop to start reading.' -ForegroundColor Green
if (-not $LocalOnly) {
  $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -ExpandProperty IPAddress
  Write-Host ''
  Write-Host 'On your phone (same Wi-Fi), open one of these in Safari while Folio is running:'
  foreach ($ip in $ips) { Write-Host "  http://${ip}:4300/" }
  Write-Host 'Then tap Share > Add to Home Screen. The first time Folio starts, Windows asks whether'
  Write-Host 'Node.js may use the network: allow it on Private networks.'
}
