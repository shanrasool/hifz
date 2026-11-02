# hifz installer for Windows (PowerShell 5.1+):
#   irm https://github.com/shanrasool/hifz/releases/latest/download/install.ps1 | iex
# Env: HIFZ_VERSION (tag, default latest), HIFZ_BIN_DIR (default %LOCALAPPDATA%\hifz\bin), HIFZ_NO_INIT=1 (skip setup),
#      HIFZ_BASE_URL (download from somewhere else)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is very slow with the progress bar on
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Repo = if ($env:HIFZ_REPO) { $env:HIFZ_REPO } else { 'shanrasool/hifz' }
$Version = if ($env:HIFZ_VERSION) { $env:HIFZ_VERSION } else { 'latest' }
$BinDir = if ($env:HIFZ_BIN_DIR) { $env:HIFZ_BIN_DIR } else { Join-Path $env:LOCALAPPDATA 'hifz\bin' }
if (-not [Environment]::Is64BitOperatingSystem) { throw 'hifz needs 64-bit Windows' }

$asset = 'hifz-windows-x64.exe'   # Windows on Arm runs it through x64 emulation
$base = if ($env:HIFZ_BASE_URL) { $env:HIFZ_BASE_URL }
        elseif ($Version -eq 'latest') { "https://github.com/$Repo/releases/latest/download" }
        else { "https://github.com/$Repo/releases/download/$Version" }

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('hifz-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
$exe = Join-Path $BinDir 'hifz.exe'
try {
  Write-Host "hifz: downloading $asset ($Version)"
  # HIFZ_BASE_URL may be a local folder (offline installs, CI): copy instead of download
  if (Test-Path -PathType Container $base) {
    Copy-Item (Join-Path $base $asset) (Join-Path $tmp 'hifz.exe')
    Copy-Item (Join-Path $base 'SHA256SUMS') (Join-Path $tmp 'SHA256SUMS')
  } else {
    Invoke-WebRequest -UseBasicParsing "$base/$asset" -OutFile (Join-Path $tmp 'hifz.exe')
    Invoke-WebRequest -UseBasicParsing "$base/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')
  }
  $line = Get-Content (Join-Path $tmp 'SHA256SUMS') | Where-Object { $_ -match (' ' + [regex]::Escape($asset) + '$') } | Select-Object -First 1
  $want = if ($line) { ($line -split '\s+')[0] } else { '' }
  $got = (Get-FileHash (Join-Path $tmp 'hifz.exe') -Algorithm SHA256).Hash.ToLower()
  if (-not $want -or $want -ne $got) { throw "hifz: checksum mismatch for $asset" }
  # a running daemon locks the old exe: stop it first
  if (Test-Path $exe) { try { & $exe daemon stop | Out-Null } catch {} ; Start-Sleep -Milliseconds 500 }
  Move-Item -Force (Join-Path $tmp 'hifz.exe') $exe
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($userPath -split ';') -contains $BinDir)) {
  $newPath = if ($userPath) { "$userPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
  Write-Host "hifz: added $BinDir to your PATH (new terminals pick it up)"
}
$env:Path = "$BinDir;$env:Path"
Write-Host "hifz: installed $exe ($(& $exe --version))"

if ($env:HIFZ_NO_INIT -ne '1') {
  Write-Host ''
  if ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) { & $exe init } else { & $exe init --yes }
}
