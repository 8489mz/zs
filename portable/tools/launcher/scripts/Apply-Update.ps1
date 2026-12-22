<#
.SYNOPSIS
  Downloads and applies a pending ZS offline update atomically (Portable launcher path).

.DESCRIPTION
  Reads the .update_pending marker file written by the backend before it exits.
  Enforces SA4 (approved channel + SHA-256 pin), verifies Content-Length with
  download retries, inspects ZIP entries against Zip Slip before extracting into
  a clean staging directory, swaps live folders atomically with file-lock retry,
  and rolls back automatically if any apply step fails.

.NOTES
  Called by Start-ZS.ps1 automatically when .update_pending is found.
  Do NOT run this script while the backend or frontend server is running.
#>

param(
  [Parameter(Mandatory = $true)][string]$PortableRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PortableRoot 'tools/launcher/lib/Common.ps1')

$paths          = Get-PathMap
$logName        = 'launcher-update.log'
$runDir         = $paths.RuntimeRunDir
$pendingFile    = Join-Path $runDir '.update_pending'
$updaterLogFile = Join-Path $paths.RuntimeLogsDir 'updater.log'
$utf8NoBom      = New-Object System.Text.UTF8Encoding($false)

function Write-UpdateLog([string]$Message, [string]$Stage = 'checking', [string]$Level = 'INFO') {
  Write-LauncherLog -Paths $paths -Name $logName -Message "[$Stage] $Message"
  try {
    Ensure-Directory -Path $paths.RuntimeLogsDir
    $utc = (Get-Date).ToUniversalTime().ToString('o')
    [System.IO.File]::AppendAllText($updaterLogFile, "[$utc] [STAGE:$Stage] [$Level] $Message`n", $utf8NoBom)
  } catch {}
  Write-Host "[ZS-Update] [$Stage] $Message"
}

function Invoke-LockRetry([scriptblock]$Action, [string]$Label) {
  $delays = @(400, 800, 1500, 2500, 4000)
  $attempt = 0
  while ($true) {
    $attempt++
    try { return (& $Action) } catch {
      if ($attempt -gt $delays.Length) { throw }
      Write-UpdateLog "File lock retry #$attempt for $Label ($($_.Exception.Message))" 'applying' 'WARN'
      Start-Sleep -Milliseconds $delays[$attempt - 1]
    }
  }
}

Write-UpdateLog 'Apply-Update.ps1 started.' 'checking'

if (-not (Test-Path -LiteralPath $pendingFile)) {
  Write-UpdateLog 'No .update_pending file found. Nothing to do.' 'checking'
  exit 0
}

$pendingRaw = Get-Content -LiteralPath $pendingFile -Raw -Encoding utf8
$pending    = $pendingRaw | ConvertFrom-Json

$version  = [string]$pending.version
$patchUrl = ([string]$pending.patchUrl).Trim()

if ([string]::IsNullOrWhiteSpace($patchUrl)) {
  Write-UpdateLog 'ERROR: patchUrl is empty in .update_pending. Removing marker.' 'checking' 'ERROR'
  Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
  exit 1
}

# Registry-only (SA4): approved channel URL + SHA-256 pin required.
if ($patchUrl -notmatch '^https://github[.]com/8489mx/zsupdates/releases/download/') {
  Write-UpdateLog 'ERROR: patchUrl is not on the approved update channel. Removing marker.' 'checking' 'ERROR'
  Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
  exit 1
}
$expectedSha256 = ''
if ($pending.PSObject.Properties['expectedSha256'] -and $pending.expectedSha256) {
  $expectedSha256 = (([string]$pending.expectedSha256).Trim() -replace '^sha256:', '').Trim().ToLowerInvariant()
}
if ($expectedSha256 -notmatch '^[0-9a-f]{64}$') {
  Write-UpdateLog 'ERROR: No trusted SHA256 digest in .update_pending. Removing marker.' 'checking' 'ERROR'
  Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
  exit 1
}

# Write-permission preflight before download/apply.
foreach ($dirCheck in @($paths.RuntimeRunDir, $paths.AppBackendDir, $paths.AppFrontendDir)) {
  if (Test-Path -LiteralPath $dirCheck) {
    $probe = Join-Path $dirCheck ".zs-write-probe-$PID.tmp"
    try {
      [System.IO.File]::WriteAllText($probe, 'ok', $utf8NoBom)
      Remove-Item -LiteralPath $probe -Force
    } catch {
      Write-UpdateLog "ERROR: Write permission denied on $dirCheck ($($_.Exception.Message))" 'checking' 'ERROR'
      exit 1
    }
  }
}

Write-UpdateLog "Applying update to v$version from: $patchUrl" 'downloading'

# ── Staging directory ─────────────────────────────────────────────────────
$stagingDir  = Join-Path $runDir "update-staging-portable-$(Get-Date -Format 'yyyyMMddHHmmss')"
$zipPath     = Join-Path $stagingDir 'patch.zip'
$partPath    = Join-Path $stagingDir 'patch.zip.part'
$extractPath = Join-Path $stagingDir 'extracted'
Ensure-Directory -Path $stagingDir
Ensure-Directory -Path $extractPath

# ── Download with Content-Length check + retry ────────────────────────────
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$downloaded = $false
$backoff = @(2, 5, 10)
for ($attempt = 1; $attempt -le 4; $attempt++) {
  $resp = $null; $rs = $null; $fs = $null
  try {
    if (Test-Path -LiteralPath $partPath) { Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue }
    $req = [System.Net.HttpWebRequest]::Create($patchUrl)
    $req.Method = 'GET'
    $req.AllowAutoRedirect = $true
    $req.Timeout = 30000
    $req.ReadWriteTimeout = 60000
    $req.UserAgent = 'Z-ERP-Portable-Updater'
    $resp = $req.GetResponse()
    if ([int]$resp.StatusCode -ne 200) { throw "HTTP $([int]$resp.StatusCode)" }
    if ([string]$resp.ContentType -match 'text/html') { throw 'Unexpected HTML response' }
    $contentLen = [int64]$resp.ContentLength
    $rs = $resp.GetResponseStream()
    $fs = [System.IO.File]::Open($partPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    $buf = New-Object byte[] 65536
    [int64]$total = 0
    while (($n = $rs.Read($buf, 0, $buf.Length)) -gt 0) { $fs.Write($buf, 0, $n); $total += $n }
    $fs.Close(); $fs = $null; $rs.Close(); $rs = $null; $resp.Close(); $resp = $null
    if ($total -le 0) { throw 'Empty download' }
    if ($contentLen -gt 0 -and $total -ne $contentLen) { throw "Incomplete download ($total != $contentLen)" }
    Move-Item -LiteralPath $partPath -Destination $zipPath -Force
    Write-UpdateLog "Download verified ($total bytes, Content-Length OK)" 'downloading'
    $downloaded = $true
    break
  } catch {
    Write-UpdateLog "Download attempt $attempt failed: $($_.Exception.Message)" 'downloading' 'WARN'
    if ($null -ne $fs) { try { $fs.Dispose() } catch {} }
    if ($null -ne $rs) { try { $rs.Dispose() } catch {} }
    if ($null -ne $resp) { try { $resp.Close() } catch {} }
    Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
    if ($attempt -le $backoff.Length) { Start-Sleep -Seconds $backoff[$attempt - 1] }
  }
}
if (-not $downloaded) {
  Write-UpdateLog 'ERROR: Download failed after retries.' 'downloading' 'ERROR'
  Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}

# ── Verify SHA-256 before extracting ──────────────────────────────────────
$receivedSha256 = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.Trim().ToLowerInvariant()
if ($receivedSha256 -ne $expectedSha256) {
  Write-UpdateLog "ERROR: SHA256 mismatch (expected=$expectedSha256 actual=$receivedSha256). Refusing to extract." 'verifying_sha' 'ERROR'
  Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}
Write-UpdateLog 'SHA256 of downloaded release verified.' 'verifying_sha'

# ── Safe Extraction with Zip Slip Pre-Check ───────────────────────────────
Write-UpdateLog "Extracting ZIP safely to staging: $extractPath" 'extracting'
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $safeRoot = [System.IO.Path]::GetFullPath($extractPath).TrimEnd('\') + '\'
  $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    if ($archive.Entries.Count -eq 0 -or $archive.Entries.Count -gt 5000) { throw 'Entry count out of bounds' }
    [int64]$expanded = 0
    foreach ($entry in $archive.Entries) {
      $norm = ($entry.FullName -replace '\\', '/')
      if ([string]::IsNullOrWhiteSpace($norm) -or $norm.StartsWith('/') -or $norm -match '^[A-Za-z]:' -or $norm.Contains("`0") -or $norm.Contains('//')) {
        throw "Zip Slip rejected: $($entry.FullName)"
      }
      foreach ($part in $norm.TrimEnd('/').Split('/')) {
        if ($part -eq '..' -or $part -eq '.') { throw "Zip Slip traversal rejected: $($entry.FullName)" }
      }
      $dest = [System.IO.Path]::GetFullPath((Join-Path $extractPath ($norm -replace '/', '\')))
      if (-not $dest.StartsWith($safeRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "Zip Slip escape rejected: $($entry.FullName)" }
      $expanded += [int64]$entry.Length
      if ($expanded -gt 536870912) { throw 'Archive expanded size exceeds limit' }
    }
    foreach ($entry in $archive.Entries) {
      $norm = ($entry.FullName -replace '\\', '/')
      $dest = [System.IO.Path]::GetFullPath((Join-Path $extractPath ($norm -replace '/', '\')))
      if ($norm.EndsWith('/')) { Ensure-Directory -Path $dest }
      else {
        Ensure-Directory -Path (Split-Path -Parent $dest)
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
      }
    }
  } finally {
    $archive.Dispose()
  }
  Write-UpdateLog 'Safe extraction complete.' 'extracting'
} catch {
  Write-UpdateLog "ERROR: Extraction failed — $($_.Exception.Message)" 'extracting' 'ERROR'
  Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}

# ── Atomic Swap with Rollback ─────────────────────────────────────────────
$swapped = New-Object System.Collections.ArrayList
try {
  $targets = @(
    @{ Src = (Join-Path $extractPath 'backend\dist');         Live = (Join-Path $paths.AppBackendDir 'dist');         IsDir = $true;  Name = 'backend/dist' },
    @{ Src = (Join-Path $extractPath 'backend\package.json'); Live = (Join-Path $paths.AppBackendDir 'package.json'); IsDir = $false; Name = 'backend/package.json' },
    @{ Src = (Join-Path $extractPath 'frontend\dist');        Live = $paths.AppFrontendDir;                           IsDir = $true;  Name = 'frontend/dist' }
  )
  foreach ($t in $targets) {
    if (-not (Test-Path -LiteralPath $t.Src)) { continue }
    $newPath  = "$($t.Live).__update_new__"
    $prevPath = "$($t.Live).__update_prev__"
    if (Test-Path -LiteralPath $newPath)  { Remove-Item -LiteralPath $newPath  -Recurse -Force }
    if (Test-Path -LiteralPath $prevPath) { Remove-Item -LiteralPath $prevPath -Recurse -Force }
    if ($t.IsDir) {
      robocopy $t.Src $newPath /MIR /R:4 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "Failed staging $($t.Name)" }
    } else {
      Copy-Item -LiteralPath $t.Src -Destination $newPath -Force
    }
    if (Test-Path -LiteralPath $t.Live) {
      Invoke-LockRetry -Label "move live $($t.Name)" -Action {
        if ($t.IsDir) { [System.IO.Directory]::Move($t.Live, $prevPath) } else { [System.IO.File]::Move($t.Live, $prevPath) }
      }
    }
    Invoke-LockRetry -Label "activate new $($t.Name)" -Action {
      if ($t.IsDir) { [System.IO.Directory]::Move($newPath, $t.Live) } else { [System.IO.File]::Move($newPath, $t.Live) }
    }
    [void]$swapped.Add(@{ Live = $t.Live; Prev = $prevPath; IsDir = $t.IsDir; Name = $t.Name })
    Write-UpdateLog "$($t.Name) applied atomically." 'applying'
  }
} catch {
  Write-UpdateLog "ERROR: Atomic apply failed ($($_.Exception.Message)); rolling back..." 'applying' 'ERROR'
  for ($i = $swapped.Count - 1; $i -ge 0; $i--) {
    $c = $swapped[$i]
    try {
      if (Test-Path -LiteralPath $c.Live) { Remove-Item -LiteralPath $c.Live -Recurse -Force }
      if (Test-Path -LiteralPath $c.Prev) {
        if ($c.IsDir) { [System.IO.Directory]::Move($c.Prev, $c.Live) } else { [System.IO.File]::Move($c.Prev, $c.Live) }
      }
    } catch {}
  }
  Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}

foreach ($c in $swapped) {
  if (Test-Path -LiteralPath $c.Prev) { Remove-Item -LiteralPath $c.Prev -Recurse -Force -ErrorAction SilentlyContinue }
}

# ── Write version marker & cleanup ────────────────────────────────────────
$versionFile = Join-Path $paths.RuntimeRunDir '.app_version'
Set-Content -LiteralPath $versionFile -Value $version -Encoding ascii
Write-UpdateLog "Written .app_version = $version" 'restarting'
Remove-Item -LiteralPath $stagingDir  -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
Write-UpdateLog "Update to v$version applied successfully." 'restarting'
exit 0
