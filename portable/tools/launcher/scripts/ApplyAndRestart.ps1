<#
.SYNOPSIS
  Applies a pending ZS update atomically with phased logging, Windows file-lock
  retry, pre-extraction Zip Slip verification, pre-migration DB snapshot, and
  automatic rollback.

.DESCRIPTION
  Spawned as a DETACHED process by the NestJS backend just before it exits with
  code 0 to trigger a self-update.

  Supports two modes:
    - Portable mode  : electronExePath NOT set in pending -> restarts Node.js backend.
    - Electron mode  : electronExePath IS set in pending  -> restarts the Electron EXE.

  Phases recorded in runtime/logs/updater.log and runtime/logs/updater-status.json:
    checking -> downloading -> verifying_sha -> stopping_services ->
    extracting -> applying -> migrating -> restarting
#>

param(
  [Parameter(Mandatory = $true)][string]$PortableRoot,
  [string]$NodeExe       = '',
  [string]$BackendCwd    = '',
  [string]$BackendEntry  = 'dist/main.js',
  [string]$BackendPort   = '3001',
  [int]$WaitBeforeApplySecs = 2
)

$ErrorActionPreference = 'Stop'

# Strip Electron forked-backend env vars so relaunching ZSystems POS.exe starts the GUI,
# never headless Node CLI mode (ELECTRON_RUN_AS_NODE=1 causes immediate exit code 0).
foreach ($envVar in @('ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'NODE_OPTIONS', 'NODE_COMPILE_CACHE')) {
  Remove-Item -LiteralPath "Env:$envVar" -ErrorAction SilentlyContinue
}

function Invoke-PgCtlSafe {
  param(
    [Parameter(Mandatory = $true)][string]$PgCtlPath,
    [Parameter(Mandatory = $true)][string]$DataDir,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $PgCtlPath -D $DataDir @Arguments 2>&1 | Out-Null
    return $LASTEXITCODE
  } catch {
    return 1
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Stop-BundledPostgresSafe {
  param(
    [Parameter(Mandatory = $true)][string]$PgCtlPath,
    [Parameter(Mandatory = $true)][string]$DataDir,
    [string]$Mode = 'fast',
    [int]$TimeoutSec = 30
  )
  if (-not (Test-Path -LiteralPath $PgCtlPath)) { return $true }
  if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'postmaster.pid'))) { return $true }
  $statusCode = Invoke-PgCtlSafe -PgCtlPath $PgCtlPath -DataDir $DataDir -Arguments @('status')
  if ($statusCode -ne 0) { return $true }
  $stopCode = Invoke-PgCtlSafe -PgCtlPath $PgCtlPath -DataDir $DataDir -Arguments @('stop', '-m', $Mode, '-w', '-t', "$TimeoutSec")
  return ($stopCode -eq 0)
}

# ── Directory & Log setup ─────────────────────────────────────────────────────
$runtimeRunDir  = Join-Path $PortableRoot 'runtime\run'
$runtimeLogsDir = Join-Path $PortableRoot 'runtime\logs'
if (-not (Test-Path $runtimeLogsDir)) {
  try { New-Item -ItemType Directory -Path $runtimeLogsDir -Force | Out-Null } catch {}
}
$entryLog       = Join-Path $runtimeLogsDir 'ps-entry.log'
$legacyLogFile  = Join-Path $runtimeLogsDir 'launcher-apply-restart.log'
$updaterLogFile = Join-Path $runtimeLogsDir 'updater.log'
$statusFile     = Join-Path $runtimeLogsDir 'updater-status.json'
try { "ENTERED SCRIPT $(Get-Date)" | Out-File $entryLog -Append -Encoding utf8 } catch {}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$stageLabelsAr = @{
  checking          = 'التحقق من الإصدار وسجل الأمان والصلاحيات'
  downloading       = 'تحميل حزمة التحديث والتحقق من اكتمال الحجم'
  verifying_sha     = 'التحقق من بصمة الأمان الرقمية (SHA-256)'
  stopping_services = 'إيقاف الخدمات المحلية وتحرير قفل الملفات'
  extracting        = 'فك ضغط الحزمة وفحص أمان المسارات في مجلد مؤقت'
  applying          = 'إنشاء نسخة احتياطية وتبديل الملفات ذرياً'
  migrating         = 'ترقية قاعدة البيانات المحلية وفحص الجاهزية'
  restarting        = 'إعادة تشغيل المنظومة والتحقق من الإقلاع'
}

$stagePercent = @{
  checking          = 10
  downloading       = 25
  verifying_sha     = 40
  stopping_services = 52
  extracting        = 64
  applying          = 78
  migrating         = 90
  restarting        = 98
}

$script:runId         = "upd-$(Get-Date -Format 'yyyyMMddHHmmss')"
$script:fromVersion   = '0.0.0'
$script:targetVersion = ''
$script:currentStage  = 'checking'
$script:startedAt     = (Get-Date).ToUniversalTime().ToString('o')
$script:stageHistory  = New-Object System.Collections.ArrayList

function Ensure-Dir {
  param([string]$DirPath)
  if (-not (Test-Path -LiteralPath $DirPath)) {
    New-Item -ItemType Directory -Path $DirPath -Force | Out-Null
  }
}

function Write-Log {
  param(
    [string]$Msg,
    [string]$Stage = $script:currentStage,
    [string]$Level = 'INFO',
    [string]$ErrorCode = ''
  )
  $utc = (Get-Date).ToUniversalTime().ToString('o')
  $codePart = if ($ErrorCode) { " [CODE:$ErrorCode]" } else { '' }
  $structuredLine = "[$utc] [STAGE:$Stage] [$Level]$codePart $Msg"
  $legacyLine = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] [$Stage] $Msg"
  try { [System.IO.File]::AppendAllText($updaterLogFile, $structuredLine + "`n", $utf8NoBom) } catch {}
  try { Add-Content -Path $legacyLogFile -Value $legacyLine -Encoding UTF8 } catch {}
  Write-Host "[ZS-ApplyRestart] $structuredLine"
}

function Write-UpdaterStatus {
  param(
    [string]$Stage,
    [string]$State,
    [int]$Percent = -1,
    [string]$ErrorCode = '',
    [string]$ErrorMessageAr = '',
    [string]$TechnicalError = '',
    [bool]$RequiresElevation = $false,
    [bool]$RolledBack = $false
  )
  $pct = if ($Percent -ge 0) { $Percent } elseif ($stagePercent.ContainsKey($Stage)) { $stagePercent[$Stage] } else { 0 }
  $labelAr = if ($stageLabelsAr.ContainsKey($Stage)) { $stageLabelsAr[$Stage] } else { $Stage }
  $nowUtc = (Get-Date).ToUniversalTime().ToString('o')
  $payload = [ordered]@{
    runId             = $script:runId
    fromVersion       = $script:fromVersion
    targetVersion     = $script:targetVersion
    stage             = $Stage
    stageLabelAr      = $labelAr
    status            = $State
    percent           = $pct
    rolledBack        = $RolledBack
    requiresElevation = $RequiresElevation
    logPath           = $updaterLogFile
    startedAt         = $script:startedAt
    updatedAt         = $nowUtc
    history           = @($script:stageHistory)
  }
  if ($ErrorCode) { $payload.errorCode = $ErrorCode }
  if ($ErrorMessageAr) { $payload.errorMessageAr = $ErrorMessageAr }
  if ($TechnicalError) { $payload.technicalError = $TechnicalError }
  try {
    Ensure-Dir -DirPath (Split-Path -Parent $statusFile)
    $tmp = "$statusFile.tmp-$PID"
    [System.IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Depth 6), $utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $statusFile -Force
  } catch {}
}

function Set-UpdaterStage {
  param(
    [string]$Stage,
    [string]$Message,
    [string]$EventStatus = 'started'
  )
  $script:currentStage = $Stage
  $nowUtc = (Get-Date).ToUniversalTime().ToString('o')
  [void]$script:stageHistory.Add([ordered]@{
    stage   = $Stage
    status  = $EventStatus
    at      = $nowUtc
    message = $Message
  })
  Write-Log -Msg $Message -Stage $Stage -Level 'INFO'
  Write-UpdaterStatus -Stage $Stage -State 'in_progress'
}

function Get-ArabicErrorMessage {
  param(
    [string]$ErrorCode,
    [string]$Stage,
    [bool]$RolledBack = $false,
    [bool]$RequiresElevation = $false
  )
  $stageAr = if ($stageLabelsAr.ContainsKey($Stage)) { $stageLabelsAr[$Stage] } else { $Stage }
  $rbText = if ($RolledBack) { ' تم استرجاع النسخة السابقة تلقائياً والحفاظ على بياناتك سليمة.' } else { '' }
  switch ($ErrorCode) {
    'UPDATE_PERMISSION_DENIED' {
      $elev = if ($RequiresElevation) {
        ' إذا كان البرنامج مثبتاً داخل Program Files، يرجى إغلاق البرنامج وتشغيله "كمسؤول" (Run as Administrator) ثم إعادة محاولة التحديث.'
      } else {
        ' يرجى التحقق من صلاحيات الكتابة على مجلد التطبيق أو تشغيل البرنامج كمسؤول.'
      }
      return "فشل التحديث في مرحلة ($stageAr): لا توجد صلاحية كتابة على مجلد التطبيق.$elev"
    }
    'UPDATE_SHA256_MISMATCH' {
      return "فشل التحديث في مرحلة ($stageAr): تعذر التحقق من بصمة الأمان (SHA-256) لحزمة التحديث، وتم إيقاف التثبيت وبقيت النسخة الحالية سليمة بدون تغيير."
    }
    'UPDATE_DOWNLOAD_INCOMPLETE' {
      return "فشل التحديث في مرحلة ($stageAr): تعذر إكمال تحميل حزمة التحديث أو لم يكتمل حجم الملف (Content-Length) بسبب تقطع الشبكة. يرجى إعادة المحاولة."
    }
    'UPDATE_PROCESS_LOCKED' {
      return "فشل التحديث في مرحلة ($stageAr): ما زالت إحدى عمليات البرنامج أو قاعدة البيانات تقفل الملفات. يرجى إغلاق جميع نوافذ النظام وإعادة المحاولة."
    }
    'UPDATE_FILE_LOCKED' {
      return "فشل التحديث في مرحلة ($stageAr): أحد ملفات البرنامج مقفول حالياً من النظام أو برنامج الحماية (Windows Defender).$rbText يُنصح باستثناء مجلد البرنامج من الحماية وإعادة المحاولة."
    }
    'UPDATE_ZIP_SLIP' {
      return "فشل التحديث في مرحلة ($stageAr): تم رفض حزمة التحديث لاحتوائها على مسارات غير آمنة (Zip Slip / Path Traversal)."
    }
    'UPDATE_INVALID_ARCHIVE' {
      return "فشل التحديث في مرحلة ($stageAr): ملف حزمة التحديث تالف أو يفتقد ملفات أساسية مطلوبة."
    }
    'UPDATE_BACKUP_FAILED' {
      return "فشل التحديث في مرحلة ($stageAr): تعذر إنشاء نسخة احتياطية آمنة قبل التحديث، وتم إيقاف العملية دون تعديل ملفات النظام."
    }
    'UPDATE_MIGRATION_FAILED' {
      return "فشل التحديث في مرحلة ($stageAr): تعذر إكمال ترقية قاعدة البيانات المحلية أو إقلاع الإصدار الجديد.$rbText"
    }
    'UPDATE_ROLLBACK_FAILED' {
      return "فشل التحديث في مرحلة ($stageAr) وتعذر إكمال الاسترجاع التلقائي بالكامل. يرجى نسخ تفاصيل الخطأ والتواصل مع الدعم الفني."
    }
    'UPDATE_REGISTRY_INVALID' {
      return "فشل التحديث في مرحلة ($stageAr): لم يتم التحقق من بيانات الإصدار في سجل التحديثات المعتمد (SA4)."
    }
    default {
      return "فشل التحديث في مرحلة ($stageAr): حدث خطأ أثناء تطبيق التحديث.$rbText"
    }
  }
}

function Test-IsFileLockException {
  param($Exception)
  if ($null -eq $Exception) { return $false }
  $hr = 0
  try { $hr = [int]$Exception.HResult } catch {}
  # 0x80070020 ERROR_SHARING_VIOLATION, 0x80070021 ERROR_LOCK_VIOLATION, 0x80070005 ERROR_ACCESS_DENIED
  if ($hr -eq -2147024864 -or $hr -eq -2147024863 -or $hr -eq -2147024891) { return $true }
  if ($Exception -is [System.IO.IOException] -or $Exception -is [System.UnauthorizedAccessException]) { return $true }
  $msg = [string]$Exception.Message
  return ($msg -match 'being used by another process|sharing violation|access.*denied|EBUSY|EPERM|cannot access the file')
}

function Invoke-WithFileLockRetry {
  param(
    [Parameter(Mandatory = $true)][scriptblock]$Action,
    [string]$Label = 'filesystem operation',
    [int[]]$BackoffMs = @(400, 800, 1200, 2000, 3000, 4000, 5000, 6000)
  )
  $attempt = 0
  while ($true) {
    $attempt++
    try {
      return (& $Action)
    } catch {
      $ex = $_.Exception
      if (-not (Test-IsFileLockException -Exception $ex) -or $attempt -gt $BackoffMs.Length) {
        throw
      }
      $delay = $BackoffMs[$attempt - 1]
      Write-Log -Msg "File lock retry #$attempt/$($BackoffMs.Length) for $Label after ${delay}ms ($($ex.Message))" -Stage $script:currentStage -Level 'WARN'
      Start-Sleep -Milliseconds $delay
    }
  }
}

function Test-IsProtectedPath {
  param([string]$TargetPath)
  $norm = $TargetPath.Replace('\', '/').ToLowerInvariant()
  return ($norm -match '/program files(/|$)|/program files \(x86\)(/|$)|/windows(/|$)')
}

function Test-DirectoryWritable {
  param([string]$TargetDir)
  $cursor = $TargetDir
  while ($cursor -and (-not (Test-Path -LiteralPath $cursor))) {
    $parent = Split-Path -Parent $cursor
    if (-not $parent -or $parent -eq $cursor) { break }
    $cursor = $parent
  }
  if (-not (Test-Path -LiteralPath $cursor)) {
    return @{ Writable = $false; Path = $TargetDir; Error = 'Directory ancestor does not exist' }
  }
  $probe = Join-Path $cursor ".zs-write-probe-$PID-$(Get-Random).tmp"
  try {
    [System.IO.File]::WriteAllText($probe, 'ok', $utf8NoBom)
    Remove-Item -LiteralPath $probe -Force -ErrorAction Stop
    return @{ Writable = $true; Path = $TargetDir; Error = '' }
  } catch {
    try { if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue } } catch {}
    return @{ Writable = $false; Path = $TargetDir; Error = $_.Exception.Message }
  }
}

function Invoke-DownloadWithContentLength {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$DestinationPath,
    [int64]$ExpectedSizeBytes = 0,
    [int[]]$BackoffSecs = @(2, 5, 10)
  )
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $partPath = "$DestinationPath.part"
  $maxAttempts = $BackoffSecs.Length + 1
  $lastErr = 'Download failed'

  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    $response = $null
    $respStream = $null
    $fileStream = $null
    try {
      if (Test-Path -LiteralPath $partPath) { Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue }
      Write-Log -Msg "Downloading archive (attempt $attempt/$maxAttempts): $Url" -Stage 'downloading'
      $req = [System.Net.HttpWebRequest]::Create($Url)
      $req.Method = 'GET'
      $req.AllowAutoRedirect = $true
      $req.MaximumAutomaticRedirections = 10
      $req.Timeout = 30000
      $req.ReadWriteTimeout = 60000
      $req.UserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Z-ERP-Desktop-Updater'

      $response = $req.GetResponse()
      $statusCode = [int]$response.StatusCode
      if ($statusCode -ne 200) {
        throw "HTTP status $statusCode"
      }
      $contentType = [string]$response.ContentType
      if ($contentType -match 'text/html') {
        throw "Unexpected HTML response ($contentType)"
      }
      $contentLength = [int64]$response.ContentLength
      if ($ExpectedSizeBytes -gt 0 -and $contentLength -gt 0 -and $contentLength -ne $ExpectedSizeBytes) {
        throw "Remote Content-Length ($contentLength) differs from manifest sizeBytes ($ExpectedSizeBytes)"
      }

      $respStream = $response.GetResponseStream()
      $fileStream = [System.IO.File]::Open($partPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $buffer = New-Object byte[] 65536
      [int64]$totalRead = 0
      while (($read = $respStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $fileStream.Write($buffer, 0, $read)
        $totalRead += $read
      }
      $fileStream.Flush()
      $fileStream.Close()
      $fileStream = $null
      $respStream.Close()
      $respStream = $null
      $response.Close()
      $response = $null

      if ($totalRead -le 0) {
        throw 'Downloaded file is empty (0 bytes)'
      }
      if ($contentLength -gt 0 -and $totalRead -ne $contentLength) {
        throw "Incomplete download: received $totalRead bytes, expected Content-Length $contentLength"
      }
      if ($ExpectedSizeBytes -gt 0 -and $totalRead -ne $ExpectedSizeBytes) {
        throw "Incomplete download: received $totalRead bytes, expected manifest size $ExpectedSizeBytes"
      }

      Invoke-WithFileLockRetry -Label 'move downloaded archive' -Action {
        if (Test-Path -LiteralPath $DestinationPath) { Remove-Item -LiteralPath $DestinationPath -Force }
        Move-Item -LiteralPath $partPath -Destination $DestinationPath -Force
      }
      $sizeMB = [Math]::Round($totalRead / 1MB, 2)
      Write-Log -Msg "Download verified complete ($totalRead bytes / $sizeMB MB, Content-Length OK) on attempt $attempt." -Stage 'downloading'
      return $totalRead
    } catch {
      $lastErr = $_.Exception.Message
      Write-Log -Msg "Download attempt $attempt/$maxAttempts failed: $lastErr" -Stage 'downloading' -Level 'WARN'
      if ($null -ne $fileStream) { try { $fileStream.Dispose() } catch {} }
      if ($null -ne $respStream) { try { $respStream.Dispose() } catch {} }
      if ($null -ne $response) { try { $response.Close() } catch {} }
      if (Test-Path -LiteralPath $partPath) { Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue }
      if ($attempt -lt $maxAttempts) {
        Start-Sleep -Seconds $BackoffSecs[$attempt - 1]
      }
    }
  }
  throw "Download failed after $maxAttempts attempts: $lastErr"
}

function Expand-ZipSafely {
  param(
    [Parameter(Mandatory = $true)][string]$ArchivePath,
    [Parameter(Mandatory = $true)][string]$DestinationDir,
    [int]$MaxEntries = 25000,
    [int64]$MaxExpandedBytes = 536870912
  )
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  Ensure-Dir -DirPath $DestinationDir
  $safeRoot = [System.IO.Path]::GetFullPath($DestinationDir).TrimEnd('\') + '\'
  $archive = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
  try {
    $entries = $archive.Entries
    if ($entries.Count -eq 0 -or $entries.Count -gt $MaxEntries) {
      throw "INVALID_ARCHIVE: ZIP entry count out of bounds ($($entries.Count))"
    }
    [int64]$totalExpanded = 0
    # Pass 1: validate EVERY entry before writing a single byte to disk (Zip Slip protection).
    foreach ($entry in $entries) {
      $norm = ($entry.FullName -replace '\\', '/')
      if ([string]::IsNullOrWhiteSpace($norm) -or
          $norm.StartsWith('/') -or
          $norm -match '^[A-Za-z]:' -or
          $norm.Contains("`0") -or
          $norm.Contains('//')) {
        throw "ZIP_SLIP: Unsafe archive entry path '$($entry.FullName)'"
      }
      $parts = $norm.TrimEnd('/').Split('/')
      foreach ($p in $parts) {
        if ($p -eq '..' -or $p -eq '.') {
          throw "ZIP_SLIP: Path traversal segment in archive entry '$($entry.FullName)'"
        }
      }
      $resolvedDest = [System.IO.Path]::GetFullPath((Join-Path $DestinationDir ($norm -replace '/', '\')))
      if (-not $resolvedDest.StartsWith($safeRoot, [StringComparison]::OrdinalIgnoreCase) -and
          ($resolvedDest.TrimEnd('\') + '\') -ne $safeRoot) {
        throw "ZIP_SLIP: Archive entry escapes staging directory '$($entry.FullName)'"
      }
      $totalExpanded += [int64]$entry.Length
      if ($totalExpanded -gt $MaxExpandedBytes) {
        throw "INVALID_ARCHIVE: Expanded archive size exceeds limit ($totalExpanded bytes)"
      }
    }

    # Pass 2: safe extraction into clean staging folder.
    foreach ($entry in $entries) {
      $norm = ($entry.FullName -replace '\\', '/')
      $destPath = [System.IO.Path]::GetFullPath((Join-Path $DestinationDir ($norm -replace '/', '\')))
      if ($norm.EndsWith('/')) {
        Ensure-Dir -DirPath $destPath
      } else {
        Ensure-Dir -DirPath (Split-Path -Parent $destPath)
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destPath, $true)
      }
    }
    return $entries.Count
  } finally {
    $archive.Dispose()
  }
}

function Stop-LingeringAppProcesses {
  param(
    [Parameter(Mandatory = $true)][string]$RootPath,
    [int]$previousElectronPid = 0,
    [int]$previousBackendPid = 0
  )
  $normRoot = [System.IO.Path]::GetFullPath($RootPath).TrimEnd('\').ToLowerInvariant()

  if ($previousBackendPid -gt 0) {
    Write-Log -Msg "Waiting for previous backend PID $previousBackendPid to exit..." -Stage 'stopping_services'
    try { Wait-Process -Id $previousBackendPid -Timeout 15 -ErrorAction Stop } catch {}
  }

  if ($previousElectronPid -gt 0) {
    Write-Log -Msg "Waiting for previous Electron PID $previousElectronPid to exit..." -Stage 'stopping_services'
    try {
      Wait-Process -Id $previousElectronPid -Timeout 45 -ErrorAction Stop
    } catch {
      if (Get-Process -Id $previousElectronPid -ErrorAction SilentlyContinue) {
        Write-Log -Msg 'ERROR: Previous Electron still owns the application files; refusing to apply update.' -Stage 'stopping_services' -Level 'ERROR' -ErrorCode 'UPDATE_PROCESS_LOCKED'
        throw 'PROCESS_LOCKED: Previous Electron process did not exit within 45 seconds'
      }
    }
    Write-Log -Msg 'Previous Electron process released its application files.' -Stage 'stopping_services'
  }

  # Wait up to 8s for Chromium child helpers / bundled node workers scoped inside $PortableRoot to exit gracefully.
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline) {
    $lingering = @()
    try {
      $allProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
      foreach ($proc in $allProcs) {
        if ([int]$proc.ProcessId -eq $PID) { continue }
        $exe = ([string]$proc.ExecutablePath).ToLowerInvariant()
        $cmd = ([string]$proc.CommandLine).ToLowerInvariant()
        if ($cmd -match 'ApplyAndRestart\.ps1') { continue }
        if (($exe -and $exe.StartsWith($normRoot)) -or ($cmd -and $cmd.Contains($normRoot) -and $proc.Name -match '^(node|ZSystems|electron|postgres)')) {
          $lingering += $proc
        }
      }
    } catch {}
    if ($lingering.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }

  # Terminate any stubborn worker still strictly inside $PortableRoot (never unrelated system processes).
  try {
    $allProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
    foreach ($proc in $allProcs) {
      if ([int]$proc.ProcessId -eq $PID) { continue }
      $exe = ([string]$proc.ExecutablePath).ToLowerInvariant()
      $cmd = ([string]$proc.CommandLine).ToLowerInvariant()
      if ($cmd -match 'ApplyAndRestart\.ps1') { continue }
      if ($proc.Name -match '^postgres') { continue } # PostgreSQL stopped cleanly via pg_ctl below.
      if (($exe -and $exe.StartsWith($normRoot)) -or ($cmd -and $cmd.Contains($normRoot) -and $proc.Name -match '^(node|ZSystems|electron)')) {
        Write-Log -Msg "Stopping lingering child process $($proc.Name) (PID $($proc.ProcessId)) inside app folder..." -Stage 'stopping_services' -Level 'WARN'
        try { Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
  } catch {}
  Start-Sleep -Milliseconds 600
}

function Resolve-DynamicBackendPort {
  param(
    [string]$FallbackPort,
    [string]$RunDir,
    [string]$DataDir
  )
  $candidates = @((Join-Path $RunDir '.backend_port'))
  if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
    $candidates += (Join-Path (Split-Path -Parent $DataDir) 'run\.backend_port')
  }
  foreach ($c in $candidates) {
    try {
      if (Test-Path -LiteralPath $c) {
        $p = (Get-Content -LiteralPath $c -Raw -Encoding utf8).Trim()
        if ($p -match '^\d{2,5}$') { return $p }
      }
    } catch {}
  }
  return $FallbackPort
}

# ── Wait briefly for HTTP response flush before reading pending marker ────────
Write-Log -Msg "ApplyAndRestart started. Waiting ${WaitBeforeApplySecs}s for backend HTTP response flush..." -Stage 'checking'
Start-Sleep -Seconds $WaitBeforeApplySecs

# ── Read the pending marker ───────────────────────────────────────────────────
$pendingFile = Join-Path $runtimeRunDir '.update_pending'
if (-not (Test-Path -LiteralPath $pendingFile)) {
  Write-Log -Msg 'No .update_pending found. Nothing to do.' -Stage 'checking'
  exit 0
}

$pending = Get-Content -LiteralPath $pendingFile -Raw -Encoding utf8 | ConvertFrom-Json

$version        = [string]$pending.version
$patchUrl       = ''
$localPatchPath = ''
$updateRepo     = '8489mz/zsupdates'
$dataDirFromEnv = ''
$previousBackendPid = 0
$expectedSizeBytes  = [int64]0

if ($pending.PSObject.Properties['runId'] -and $pending.runId) { $script:runId = [string]$pending.runId }
if ($pending.PSObject.Properties['fromVersion'] -and $pending.fromVersion) { $script:fromVersion = [string]$pending.fromVersion }
$script:targetVersion = $version

if ($pending.PSObject.Properties['logsDir'] -and $pending.logsDir) {
  $runtimeLogsDir = [string]$pending.logsDir
  $updaterLogFile = Join-Path $runtimeLogsDir 'updater.log'
  $statusFile     = Join-Path $runtimeLogsDir 'updater-status.json'
  $legacyLogFile  = Join-Path $runtimeLogsDir 'launcher-apply-restart.log'
}
if ($pending.PSObject.Properties['patchUrl'] -and $pending.patchUrl) { $patchUrl = ([string]$pending.patchUrl).Trim() }
if ($pending.PSObject.Properties['localPatchPath'] -and $pending.localPatchPath) { $localPatchPath = ([string]$pending.localPatchPath).Trim() }
if ($pending.PSObject.Properties['updateRepo'] -and $pending.updateRepo) { $updateRepo = ([string]$pending.updateRepo).Trim() }
if ($pending.PSObject.Properties['dataDir'] -and $pending.dataDir) { $dataDirFromEnv = ([string]$pending.dataDir).Trim() }
if ($pending.PSObject.Properties['backendPid'] -and $pending.backendPid) { $previousBackendPid = [int]$pending.backendPid }
if ($pending.PSObject.Properties['expectedSizeBytes'] -and $pending.expectedSizeBytes) { $expectedSizeBytes = [int64]$pending.expectedSizeBytes }

if ($pending.PSObject.Properties['nodeExe']      -and $pending.nodeExe)      { $NodeExe      = [string]$pending.nodeExe }
if ($pending.PSObject.Properties['backendCwd']   -and $pending.backendCwd)   { $BackendCwd   = [string]$pending.backendCwd }
if ($pending.PSObject.Properties['backendEntry'] -and $pending.backendEntry) { $BackendEntry = [string]$pending.backendEntry }
if ($pending.PSObject.Properties['backendPort']  -and $pending.backendPort)  { $BackendPort  = [string]$pending.backendPort }

# ── Detect Electron mode ──────────────────────────────────────────────────────
$electronExePath = ''
if ($pending.PSObject.Properties['electronExePath'] -and $pending.electronExePath) {
  $electronExePath = [string]$pending.electronExePath
}
$isElectronMode = (-not [string]::IsNullOrWhiteSpace($electronExePath)) -and (Test-Path -LiteralPath $electronExePath)
$previousElectronPid = 0
if ($pending.PSObject.Properties['electronMainPid'] -and $pending.electronMainPid) {
  $previousElectronPid = [int]$pending.electronMainPid
}

function Abort-BeforeApply {
  param(
    [string]$Message,
    [string]$Stage = $script:currentStage,
    [string]$ErrorCode = 'UPDATE_UNKNOWN',
    [bool]$RequiresElevation = $false
  )
  $nowUtc = (Get-Date).ToUniversalTime().ToString('o')
  [void]$script:stageHistory.Add([ordered]@{
    stage     = $Stage
    status    = 'failed'
    at        = $nowUtc
    message   = $Message
    errorCode = $ErrorCode
  })
  $msgAr = Get-ArabicErrorMessage -ErrorCode $ErrorCode -Stage $Stage -RolledBack $false -RequiresElevation $RequiresElevation
  Write-Log -Msg "Update cancelled before changing application files: $Message" -Stage $Stage -Level 'ERROR' -ErrorCode $ErrorCode
  Write-UpdaterStatus -Stage $Stage -State 'failed' -ErrorCode $ErrorCode -ErrorMessageAr $msgAr -TechnicalError $Message -RequiresElevation $RequiresElevation -RolledBack $false
  Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
  if ($isElectronMode -and (Test-Path -LiteralPath $electronExePath)) {
    Write-Log -Msg 'Reopening the previous, unchanged Electron application.' -Stage $Stage
    Start-Process -FilePath $electronExePath -WorkingDirectory $PortableRoot -WindowStyle Normal | Out-Null
  }
  exit 1
}

# ── STAGE 1: checking ─────────────────────────────────────────────────────────
Set-UpdaterStage -Stage 'checking' -Message "Starting update v$($script:fromVersion) -> v$version (Mode: $(if ($isElectronMode) { 'Electron' } else { 'Portable' }))"

if ($isElectronMode) {
  $unpackedBase = Join-Path $PortableRoot 'resources\app.asar.unpacked'
  $resolvedDataDir = if (-not [string]::IsNullOrWhiteSpace($dataDirFromEnv) -and (Test-Path -LiteralPath (Join-Path $dataDirFromEnv 'PG_VERSION'))) {
    $dataDirFromEnv
  } else {
    Join-Path $PortableRoot 'runtime\data'
  }
  $pathMap = @{
    RuntimeDir     = Join-Path $PortableRoot 'runtime'
    RuntimeRunDir  = $runtimeRunDir
    DataDir        = $resolvedDataDir
    AppBackendDir  = Join-Path $unpackedBase 'electron\backend'
    AppFrontendDir = Join-Path $unpackedBase 'dist'
    PostgresBinDir = Join-Path $PortableRoot 'runtime\postgres\bin'
    ConfigDir      = ''
    BundledNodeExe = Join-Path $PortableRoot 'runtime\node\node.exe'
  }
} else {
  . (Join-Path $PortableRoot 'tools\launcher\lib\Common.ps1')
  $cmn = Get-PathMap
  $pathMap = @{
    RuntimeDir     = $cmn.RuntimeDir
    RuntimeRunDir  = $cmn.RuntimeRunDir
    DataDir        = $cmn.RuntimeDataDir
    AppBackendDir  = $cmn.AppBackendDir
    AppFrontendDir = $cmn.AppFrontendDir
    PostgresBinDir = $cmn.PostgresBinDir
    ConfigDir      = $cmn.ConfigDir
    BundledNodeExe = $cmn.BundledNodeExe
  }
}

# Pre-flight write-permission verification BEFORE touching or stopping anything.
$writeTargets = @(
  $PortableRoot,
  $pathMap.RuntimeRunDir,
  $runtimeLogsDir,
  (Join-Path $pathMap.RuntimeDir 'backups'),
  $pathMap.AppBackendDir,
  $pathMap.AppFrontendDir
)
$unwritable = @()
foreach ($wt in $writeTargets) {
  $probeRes = Test-DirectoryWritable -TargetDir $wt
  if (-not $probeRes.Writable) {
    $unwritable += "$($probeRes.Path) ($($probeRes.Error))"
  }
}
if ($unwritable.Count -gt 0) {
  $needsElev = (Test-IsProtectedPath -TargetPath $PortableRoot) -or ($unwritable.Count -gt 0)
  Abort-BeforeApply -Message ("No write permission on: " + ($unwritable -join '; ')) -Stage 'checking' -ErrorCode 'UPDATE_PERMISSION_DENIED' -RequiresElevation $needsElev
}

if ([string]::IsNullOrWhiteSpace($patchUrl) -and [string]::IsNullOrWhiteSpace($localPatchPath)) {
  Abort-BeforeApply -Message 'No patch URL or local patch source was supplied' -Stage 'checking' -ErrorCode 'UPDATE_REGISTRY_INVALID'
}

# SA4 Registry pinning: expectedSha256 (64 lowercase hex) and approved channel URL (8489mz/zsupdates).
$expectedSha256 = ''
if ($pending.PSObject.Properties['expectedSha256'] -and $pending.expectedSha256) {
  $expectedSha256 = (([string]$pending.expectedSha256).Trim() -replace '^sha256:', '').Trim().ToLowerInvariant()
}
$approvedRepoEscaped = [regex]::Escape($updateRepo)
$approvedUrlRegex = "^https://github[.]com/$approvedRepoEscaped/releases/download/"

if ([string]::IsNullOrWhiteSpace($localPatchPath)) {
  if ($updateRepo -eq '8489mz/zsupdates') {
    $approvedUrlRegex = '^https://github[.]com/8489mz/zsupdates/releases/download/'
  }
  if ($patchUrl -notmatch $approvedUrlRegex) {
    Abort-BeforeApply -Message "Patch URL is not on the approved update channel ($updateRepo): $patchUrl" -Stage 'checking' -ErrorCode 'UPDATE_REGISTRY_INVALID'
  }
  # Cross-check version-specific manifest on trusted channel with retry + BOM strip.
  $manifestVerified = $false
  $manifestLastErr = ''
  $manifestUrls = @(
    "https://raw.githubusercontent.com/$updateRepo/main/releases/manifest-$version.json",
    "https://raw.githubusercontent.com/$updateRepo/main/releases/manifest-latest.json"
  )
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  foreach ($mUrl in $manifestUrls) {
    if ($manifestVerified) { break }
    for ($mTry = 1; $mTry -le 3; $mTry++) {
      try {
        $resp = Invoke-WebRequest -Uri $mUrl -UseBasicParsing -TimeoutSec 20 -Headers @{ 'User-Agent' = 'Z-ERP-Desktop-Updater'; 'Accept' = 'application/json' }
        $rawText = ([string]$resp.Content).TrimStart([char]0xFEFF).Trim()
        if (-not $rawText.StartsWith('{')) { throw 'Manifest response is not JSON' }
        $trusted = $rawText | ConvertFrom-Json
        if ([string]$trusted.version -ne [string]$version) {
          throw "Manifest version mismatch ($($trusted.version) != $version)"
        }
        $trustedUrl = ([string]$trusted.patchUrl).Trim()
        if ($trustedUrl -notmatch $approvedUrlRegex) { throw 'Untrusted release URL in remote manifest' }
        if ($patchUrl -and $patchUrl -ne $trustedUrl) { throw "Release URL mismatch ($patchUrl != $trustedUrl)" }
        $trustedSha = (([string]$trusted.sha256).Trim() -replace '^sha256:', '').Trim().ToLowerInvariant()
        if ($trustedSha -notmatch '^[0-9a-f]{64}$') { throw 'Remote manifest missing valid SHA-256 pin' }
        if ($expectedSha256 -and $expectedSha256 -ne $trustedSha) {
          throw "Pending expectedSha256 ($expectedSha256) differs from channel manifest ($trustedSha)"
        }
        $patchUrl = $trustedUrl
        $expectedSha256 = $trustedSha
        if ($trusted.PSObject.Properties['sizeBytes'] -and [int64]$trusted.sizeBytes -gt 0) {
          $expectedSizeBytes = [int64]$trusted.sizeBytes
        }
        $manifestVerified = $true
        break
      } catch {
        $manifestLastErr = $_.Exception.Message
        if ($mTry -lt 3) { Start-Sleep -Seconds ($mTry * 2) }
      }
    }
  }
  if (-not $manifestVerified) {
    Abort-BeforeApply -Message "Official GitHub release manifest verification failed: $manifestLastErr" -Stage 'checking' -ErrorCode 'UPDATE_REGISTRY_INVALID'
  }
}

if ($expectedSha256 -notmatch '^[0-9a-f]{64}$') {
  Abort-BeforeApply -Message 'No trusted SHA256 digest was supplied' -Stage 'checking' -ErrorCode 'UPDATE_REGISTRY_INVALID'
}
Set-UpdaterStage -Stage 'checking' -Message "Preflight, write permissions, and SA4 pin verified for v$version" -EventStatus 'completed'

# ── STAGE 2: downloading ──────────────────────────────────────────────────────
$stagingDir = Join-Path $pathMap.RuntimeRunDir "update-staging\$($script:runId)"
$zipPath    = Join-Path $stagingDir 'patch.zip'
$extractDir = Join-Path $stagingDir 'extracted'
Ensure-Dir -DirPath $stagingDir

Set-UpdaterStage -Stage 'downloading' -Message $(if ($localPatchPath) { "Staging local patch: $localPatchPath" } else { "Downloading verified patch for v$version" })
if ((-not [string]::IsNullOrWhiteSpace($localPatchPath)) -and (Test-Path -LiteralPath $localPatchPath)) {
  Copy-Item -LiteralPath $localPatchPath -Destination $zipPath -Force
  Set-UpdaterStage -Stage 'downloading' -Message "Local patch staged from $localPatchPath" -EventStatus 'completed'
} else {
  if ($patchUrl -notmatch '^https://github[.]com/8489mz/zsupdates/releases/download/' -and $patchUrl -notmatch $approvedUrlRegex) {
    Abort-BeforeApply -Message 'Patch URL is not on the approved update channel' -Stage 'downloading' -ErrorCode 'UPDATE_REGISTRY_INVALID'
  }
  try {
    $bytesDownloaded = Invoke-DownloadWithContentLength -Url $patchUrl -DestinationPath $zipPath -ExpectedSizeBytes $expectedSizeBytes
    Set-UpdaterStage -Stage 'downloading' -Message "Patch downloaded and Content-Length verified ($bytesDownloaded bytes)" -EventStatus 'completed'
  } catch {
    $dlErr = $_.Exception.Message
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    Abort-BeforeApply -Message $dlErr -Stage 'downloading' -ErrorCode 'UPDATE_DOWNLOAD_INCOMPLETE'
  }
}

# ── STAGE 3: verifying_sha ────────────────────────────────────────────────────
Set-UpdaterStage -Stage 'verifying_sha' -Message 'Verifying SHA-256 checksum of release archive'
if (-not (Test-Path -LiteralPath $zipPath)) {
  Abort-BeforeApply -Message 'Release ZIP missing before SHA-256 verification' -Stage 'verifying_sha' -ErrorCode 'UPDATE_DOWNLOAD_INCOMPLETE'
}
$receivedSha256 = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.Trim().ToLowerInvariant()
if ($receivedSha256 -ne $expectedSha256) {
  Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
  Abort-BeforeApply -Message "SHA256 mismatch: expected=$expectedSha256 actual=$receivedSha256" -Stage 'verifying_sha' -ErrorCode 'UPDATE_SHA256_MISMATCH'
}
Set-UpdaterStage -Stage 'verifying_sha' -Message 'SHA256 of downloaded release verified.' -EventStatus 'completed'

# ── STAGE 4: stopping_services ────────────────────────────────────────────────
Set-UpdaterStage -Stage 'stopping_services' -Message 'Waiting for Electron, backend workers, and PostgreSQL to release file handles'
try {
  Stop-LingeringAppProcesses -RootPath $PortableRoot -PreviousElectronPid $(if ($isElectronMode) { $previousElectronPid } else { 0 }) -PreviousBackendPid $previousBackendPid
  if ($isElectronMode) {
    $pgCtl = Join-Path $pathMap.PostgresBinDir 'pg_ctl.exe'
    if ((Test-Path -LiteralPath (Join-Path $pathMap.DataDir 'PG_VERSION')) -and (Test-Path -LiteralPath $pgCtl)) {
      if (Test-Path -LiteralPath (Join-Path $pathMap.DataDir 'postmaster.pid')) {
        Write-Log -Msg 'Stopping bundled PostgreSQL cleanly (-m fast -w)...' -Stage 'stopping_services'
        if (-not (Stop-BundledPostgresSafe -PgCtlPath $pgCtl -DataDir $pathMap.DataDir -Mode 'fast' -TimeoutSec 30)) {
          throw 'PostgreSQL did not stop cleanly before snapshot'
        }
      }
    }
  }
} catch {
  $stopMsg = $_.Exception.Message
  $stopCode = if ($stopMsg -match 'PROCESS_LOCKED') { 'UPDATE_PROCESS_LOCKED' } else { 'UPDATE_PROCESS_LOCKED' }
  Abort-BeforeApply -Message $stopMsg -Stage 'stopping_services' -ErrorCode $stopCode
}
Set-UpdaterStage -Stage 'stopping_services' -Message 'All local services stopped and handles released' -EventStatus 'completed'

# ── STAGE 5: extracting ───────────────────────────────────────────────────────
Set-UpdaterStage -Stage 'extracting' -Message 'Inspecting archive for Zip Slip and extracting to clean staging directory'
try {
  if (Test-Path -LiteralPath $extractDir) { Remove-Item -LiteralPath $extractDir -Recurse -Force }
  $entryCount = Expand-ZipSafely -ArchivePath $zipPath -DestinationDir $extractDir
  Write-Log -Msg "Extracted $entryCount archive entries into staging." -Stage 'extracting'

  $manifestFile = Join-Path $extractDir 'update-manifest.json'
  if (-not (Test-Path -LiteralPath $manifestFile)) { throw 'INVALID_ARCHIVE: update-manifest.json missing' }
  $manifestRaw = (Get-Content -LiteralPath $manifestFile -Raw -Encoding utf8).TrimStart([char]0xFEFF)
  $manifest = $manifestRaw | ConvertFrom-Json
  if ([string]$manifest.version -ne [string]$version) { throw "INVALID_ARCHIVE: ZIP version ($($manifest.version)) differs from release ($version)" }
  if (-not $manifest.files -or $manifest.files.Count -lt 3) { throw 'INVALID_ARCHIVE: ZIP manifest contains no file hashes' }

  $safeRoot = [System.IO.Path]::GetFullPath($extractDir).TrimEnd('\') + '\'
  $sha256Algo = [System.Security.Cryptography.SHA256]::Create()
  try {
    foreach ($f in $manifest.files) {
      $rel = [string]$f.path
      if (-not $rel -or $rel -match '(^[\\/]|^[A-Za-z]:|(^|[\\/])[.][.]([\\/]|$))') { throw "ZIP_SLIP: Unsafe archive path: $rel" }
      $filePath = [System.IO.Path]::GetFullPath((Join-Path $extractDir ($rel -replace '/', '\')))
      if (-not $filePath.StartsWith($safeRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "ZIP_SLIP: Path traversal: $rel" }
      if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) { throw "INVALID_ARCHIVE: Missing patch file: $rel" }
      $expectedFileSha = (([string]$f.sha256).Trim() -replace '^sha256:', '').Trim().ToLowerInvariant()
      $stream = [System.IO.File]::OpenRead($filePath)
      try {
        $hashBytes = $sha256Algo.ComputeHash($stream)
      } finally {
        $stream.Dispose()
      }
      $actualFileSha = ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
      if ($actualFileSha -ne $expectedFileSha) {
        throw "SHA_MISMATCH: Patch checksum mismatch for $rel"
      }
    }
  } finally {
    $sha256Algo.Dispose()
  }
  if (-not (Test-Path -LiteralPath (Join-Path $extractDir 'backend\dist\main.js')) -or
      -not (Test-Path -LiteralPath (Join-Path $extractDir 'frontend\dist\index.html')) -or
      -not (Test-Path -LiteralPath (Join-Path $extractDir 'backend\package.json'))) {
    throw 'INVALID_ARCHIVE: The patch is missing backend/dist/main.js, frontend/dist/index.html, or backend/package.json'
  }
  Set-UpdaterStage -Stage 'extracting' -Message 'Archive extracted and complete update manifest verified.' -EventStatus 'completed'
} catch {
  $extMsg = $_.Exception.Message
  $extCode = if ($extMsg -match 'ZIP_SLIP') { 'UPDATE_ZIP_SLIP' } elseif ($extMsg -match 'SHA_MISMATCH') { 'UPDATE_SHA256_MISMATCH' } else { 'UPDATE_INVALID_ARCHIVE' }
  Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  Abort-BeforeApply -Message $extMsg -Stage 'extracting' -ErrorCode $extCode
}

# ── STAGE 6: applying (Pre-Update Backup + Atomic Directory Swap) ─────────────
Set-UpdaterStage -Stage 'applying' -Message 'Creating pre-update backup and performing atomic file swap'

$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $pathMap.RuntimeDir "backups\pre-update-v$version-$timestamp"
Ensure-Dir -DirPath $backupDir

try {
  Write-Log -Msg "Creating pre-update backup at $backupDir..." -Stage 'applying'
  $backendDistSrc = Join-Path $pathMap.AppBackendDir 'dist'
  if (Test-Path -LiteralPath $backendDistSrc) {
    $backendDistDest = Join-Path $backupDir 'backend\dist'
    robocopy $backendDistSrc $backendDistDest /E /IS /IT /R:4 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed for backend dist backup (exit $LASTEXITCODE)" }
  }
  $pkgSrc = Join-Path $pathMap.AppBackendDir 'package.json'
  if (Test-Path -LiteralPath $pkgSrc) {
    Ensure-Dir -DirPath (Join-Path $backupDir 'backend')
    Copy-Item -LiteralPath $pkgSrc -Destination (Join-Path $backupDir 'backend\package.json') -Force
  }
  $frontendDistSrc = $pathMap.AppFrontendDir
  if (Test-Path -LiteralPath $frontendDistSrc) {
    $frontendDistDest = Join-Path $backupDir 'frontend\dist'
    robocopy $frontendDistSrc $frontendDistDest /E /IS /IT /R:4 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed for frontend dist backup (exit $LASTEXITCODE)" }
  }

  # Snapshot complete PostgreSQL cluster + credentials (Electron) or pg_dump -Fc (Portable).
  if ($isElectronMode) {
    $dataDir = $pathMap.DataDir
    $pgCtl = Join-Path $pathMap.PostgresBinDir 'pg_ctl.exe'
    if (-not (Test-Path -LiteralPath (Join-Path $dataDir 'PG_VERSION')) -or -not (Test-Path -LiteralPath $pgCtl)) {
      throw 'PostgreSQL cluster or pg_ctl missing; cannot safely update'
    }
    if (-not (Stop-BundledPostgresSafe -PgCtlPath $pgCtl -DataDir $dataDir -Mode 'fast' -TimeoutSec 30)) {
      throw 'PostgreSQL did not stop for snapshot'
    }
    $clusterBackup = Join-Path $backupDir 'postgres-data'
    robocopy $dataDir $clusterBackup /MIR /R:4 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8 -or -not (Test-Path -LiteralPath (Join-Path $clusterBackup 'PG_VERSION'))) {
      throw "Database snapshot could not be verified (robocopy $LASTEXITCODE)"
    }
    $dataPgAuthFile = Join-Path $dataDir '.postgres-auth.json'
    $legacyPgAuthFile = Join-Path $pathMap.RuntimeDir '.postgres-auth.json'
    if (Test-Path -LiteralPath $dataPgAuthFile) {
      Copy-Item -LiteralPath $dataPgAuthFile -Destination (Join-Path $backupDir 'postgres-auth.json') -Force
    } elseif (Test-Path -LiteralPath $legacyPgAuthFile) {
      Copy-Item -LiteralPath $legacyPgAuthFile -Destination (Join-Path $backupDir 'postgres-auth.json') -Force
    } else {
      Set-Content -LiteralPath (Join-Path $backupDir 'postgres-auth.absent') -Value 'not-present-before-update'
    }
    Write-Log -Msg 'Complete PostgreSQL cluster and authentication backup verified.' -Stage 'applying'
  } else {
    $pgDump = Join-Path $pathMap.PostgresBinDir 'pg_dump.exe'
    if (Test-Path -LiteralPath $pgDump) {
      $envFile = Join-Path $pathMap.ConfigDir '.env.offline'
      if (Test-Path -LiteralPath $envFile) {
        $envMap  = Get-EnvMap -EnvFile $envFile
        $dbPort  = Get-EnvValue -EnvMap $envMap -Key 'DB_PORT'     -Default '5432'
        $dbUser  = Get-EnvValue -EnvMap $envMap -Key 'DB_USER'     -Default 'postgres'
        $dbName  = Get-EnvValue -EnvMap $envMap -Key 'DB_NAME'     -Default 'postgres'
        $dbPass  = Get-EnvValue -EnvMap $envMap -Key 'DB_PASSWORD' -Default 'postgres'
        $env:PGPASSWORD = $dbPass
        $dbBackupPath = Join-Path $backupDir 'database.sql'
        & $pgDump -h 127.0.0.1 -p $dbPort -U $dbUser -d $dbName -F c -f $dbBackupPath
        if ($LASTEXITCODE -ne 0) { throw "pg_dump failed (exit $LASTEXITCODE)" }
        Write-Log -Msg 'Database backup completed.' -Stage 'applying'
      }
    }
  }
} catch {
  Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  Abort-BeforeApply -Message "Pre-update backup failed: $($_.Exception.Message)" -Stage 'applying' -ErrorCode 'UPDATE_BACKUP_FAILED'
}

# Atomic swap state tracking so rollback can restore atomically via directory rename first.
$swappedComponents = New-Object System.Collections.ArrayList
$applySuccess = $false
$failureStage = 'applying'
$failureCode  = 'UPDATE_UNKNOWN'
$failureTechnical = ''

function Invoke-AtomicSwapComponent {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$LivePath,
    [Parameter(Mandatory = $true)][bool]$IsDirectory,
    [Parameter(Mandatory = $true)][string]$Label
  )
  $newPath  = "$LivePath.__update_new__"
  $prevPath = "$LivePath.__update_prev__"
  $parentDir = Split-Path -Parent $LivePath
  Ensure-Dir -DirPath $parentDir

  if (Test-Path -LiteralPath $newPath) { Remove-Item -LiteralPath $newPath -Recurse -Force }
  if (Test-Path -LiteralPath $prevPath) { Remove-Item -LiteralPath $prevPath -Recurse -Force }

  # 1. Copy staged payload onto the SAME NTFS volume as the live folder so Move is O(1) atomic.
  if ($IsDirectory) {
    robocopy $SourcePath $newPath /MIR /R:4 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Failed staging $Label to $newPath (robocopy $LASTEXITCODE)" }
  } else {
    Copy-Item -LiteralPath $SourcePath -Destination $newPath -Force -ErrorAction Stop
  }

  # 2. Move LIVE -> PREV (with retry on EBUSY / Defender / sharing violations).
  $hadLive = Test-Path -LiteralPath $LivePath
  if ($hadLive) {
    Invoke-WithFileLockRetry -Label "move live $Label -> prev" -Action {
      if ($IsDirectory) {
        [System.IO.Directory]::Move($LivePath, $prevPath)
      } else {
        [System.IO.File]::Move($LivePath, $prevPath)
      }
    }
  }

  # 3. Move NEW -> LIVE (restore PREV immediately if this move fails).
  try {
    Invoke-WithFileLockRetry -Label "activate new $Label -> live" -Action {
      if ($IsDirectory) {
        [System.IO.Directory]::Move($newPath, $LivePath)
      } else {
        [System.IO.File]::Move($newPath, $LivePath)
      }
    }
  } catch {
    if ($hadLive -and (-not (Test-Path -LiteralPath $LivePath)) -and (Test-Path -LiteralPath $prevPath)) {
      try {
        Invoke-WithFileLockRetry -Label "immediate restore $Label" -Action {
          if ($IsDirectory) { [System.IO.Directory]::Move($prevPath, $LivePath) }
          else { [System.IO.File]::Move($prevPath, $LivePath) }
        }
      } catch {}
    }
    throw
  }

  [void]$swappedComponents.Add(@{
    Label       = $Label
    LivePath    = $LivePath
    PrevPath    = $prevPath
    NewPath     = $newPath
    IsDirectory = $IsDirectory
  })
  Write-Log -Msg "$Label swapped atomically." -Stage 'applying'
}

try {
  $srcBackend  = Join-Path $extractDir 'backend\dist'
  $srcPkg      = Join-Path $extractDir 'backend\package.json'
  $srcFrontend = Join-Path $extractDir 'frontend\dist'

  Invoke-AtomicSwapComponent -SourcePath $srcBackend  -LivePath (Join-Path $pathMap.AppBackendDir 'dist')         -IsDirectory $true  -Label 'backend/dist'
  Invoke-AtomicSwapComponent -SourcePath $srcPkg      -LivePath (Join-Path $pathMap.AppBackendDir 'package.json') -IsDirectory $false -Label 'backend/package.json'
  Invoke-AtomicSwapComponent -SourcePath $srcFrontend -LivePath $pathMap.AppFrontendDir                           -IsDirectory $true  -Label 'frontend/dist'

  # Update optional loading.html and ZMT scripts with file-lock retry.
  $srcLoading = Join-Path $extractDir 'frontend\electron\loading.html'
  if (-not (Test-Path -LiteralPath $srcLoading)) { $srcLoading = Join-Path $extractDir 'frontend\dist\loading.html' }
  if ($isElectronMode -and (Test-Path -LiteralPath $srcLoading)) {
    foreach ($destLoading in @(
      (Join-Path $pathMap.AppFrontendDir 'loading.html'),
      (Join-Path $pathMap.AppFrontendDir '..\electron\loading.html'),
      (Join-Path $PortableRoot 'resources\loading.html')
    )) {
      if (Test-Path -LiteralPath (Split-Path -Parent $destLoading)) {
        try {
          Invoke-WithFileLockRetry -Label "copy loading.html" -BackoffMs @(300, 600, 1200) -Action {
            Copy-Item -LiteralPath $srcLoading -Destination $destLoading -Force
          }
        } catch {}
      }
    }
  }

  $srcZmt = Join-Path $extractDir 'zmt.bat'
  if (Test-Path -LiteralPath $srcZmt) {
    try {
      Invoke-WithFileLockRetry -Label 'copy zmt.bat' -BackoffMs @(300, 600, 1200) -Action {
        Copy-Item -LiteralPath $srcZmt -Destination (Join-Path $PortableRoot 'zmt.bat') -Force
      }
    } catch {}
  }
  $srcZmtScripts = Join-Path $extractDir 'scripts'
  if (Test-Path -LiteralPath $srcZmtScripts) {
    $destScripts = Join-Path $PortableRoot 'scripts'
    Ensure-Dir -DirPath $destScripts
    try {
      Invoke-WithFileLockRetry -Label 'copy zmt scripts' -BackoffMs @(300, 600, 1200) -Action {
        Copy-Item -Path (Join-Path $srcZmtScripts '*') -Destination $destScripts -Recurse -Force
      }
    } catch {}
  }

  Set-UpdaterStage -Stage 'applying' -Message 'Atomic swap of backend and frontend artifacts succeeded.' -EventStatus 'completed'

  # ── STAGE 7: migrating ──────────────────────────────────────────────────────
  $failureStage = 'migrating'
  Set-UpdaterStage -Stage 'migrating' -Message 'Running local database migrations and verifying backend readiness'

  if (-not $isElectronMode) {
    $envFile = Join-Path $pathMap.ConfigDir '.env.offline'
    if (Test-Path -LiteralPath $envFile) {
      $envMap = Get-EnvMap -EnvFile $envFile
      Export-EnvMap -EnvMap $envMap
      $migrationCmd = Resolve-MigrationCommand -Paths $cmn -EnvMap $envMap
      if ($migrationCmd) {
        Invoke-BackendCommand -Command $migrationCmd -WorkingDirectory $BackendCwd -Label 'Migrations'
        if ($LASTEXITCODE -ne 0) {
          throw "Database migrations failed (exit $LASTEXITCODE)."
        }
        Write-Log -Msg 'Portable database migrations complete.' -Stage 'migrating'
      }
    }
  } else {
    # Electron runs database migrations on boot (with automatic pre-migration pg_dump).
    # Dynamically re-read .backend_port in case Electron shifted ports (e.g. 3001 -> 3002).
    Write-Log -Msg "Starting patched Electron for migration + health verification ($electronExePath)..." -Stage 'migrating'
    $newProc = Start-Process -FilePath $electronExePath -WorkingDirectory $PortableRoot -WindowStyle Normal -PassThru
    Write-Log -Msg "Patched Electron launched (PID: $($newProc.Id)). Waiting up to 150s for /health/ready..." -Stage 'migrating'
    $healthy = $false
    $deadline = (Get-Date).AddSeconds(150)
    while ((Get-Date) -lt $deadline) {
      $newProc.Refresh()
      if ($newProc.HasExited) {
        Write-Log -Msg "Patched Electron process (PID $($newProc.Id)) exited prematurely with exit code $($newProc.ExitCode)." -Stage 'migrating' -Level 'ERROR'
        break
      }
      $livePort = Resolve-DynamicBackendPort -FallbackPort $BackendPort -RunDir $pathMap.RuntimeRunDir -DataDir $pathMap.DataDir
      $portsToCheck = @($livePort)
      if ($BackendPort -and $BackendPort -ne $livePort) { $portsToCheck += $BackendPort }
      foreach ($pCheck in $portsToCheck) {
        try {
          $healthUrl = "http://127.0.0.1:$pCheck/health/ready"
          $check = Invoke-WebRequest -Uri $healthUrl -Method Get -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
          if ([int]$check.StatusCode -eq 200) {
            $BackendPort = $pCheck
            $healthy = $true
            break
          }
        } catch {}
      }
      if ($healthy) { break }
      Start-Sleep -Milliseconds 800
    }
    if (-not $healthy) {
      Write-Log -Msg 'New Electron release did not become healthy; reverting code and database.' -Stage 'migrating' -Level 'ERROR' -ErrorCode 'UPDATE_MIGRATION_FAILED'
      $newProc.Refresh()
      if (-not $newProc.HasExited) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { taskkill /PID $newProc.Id /T /F 2>&1 | Out-Null } catch {} finally { $ErrorActionPreference = $prevEap }
      }
      Start-Sleep -Milliseconds 800
      $pgCtl = Join-Path $pathMap.PostgresBinDir 'pg_ctl.exe'
      [void](Stop-BundledPostgresSafe -PgCtlPath $pgCtl -DataDir $pathMap.DataDir -Mode 'immediate' -TimeoutSec 20)
      throw 'Electron failed to pass backend and migration readiness'
    }
    Write-Log -Msg "Patched Electron and PostgreSQL migrations passed HTTP readiness on port $BackendPort." -Stage 'migrating'
  }

  Set-UpdaterStage -Stage 'migrating' -Message 'Migrations and readiness checks passed.' -EventStatus 'completed'
  $applySuccess = $true

} catch {
  $failureTechnical = $_.Exception.Message
  if (Test-IsFileLockException -Exception $_.Exception) {
    $failureCode = 'UPDATE_FILE_LOCKED'
  } elseif ($failureStage -eq 'migrating') {
    $failureCode = 'UPDATE_MIGRATION_FAILED'
  } else {
    $failureCode = 'UPDATE_UNKNOWN'
  }
  Write-Log -Msg "ERROR: Update application failed at stage '$failureStage': $failureTechnical" -Stage $failureStage -Level 'ERROR' -ErrorCode $failureCode
}

# ── Automatic Rollback on ANY failure after swap ──────────────────────────────
$rollbackOk = $true
if (-not $applySuccess) {
  Write-Log -Msg "Initiating automatic rollback from atomic prev slots / $backupDir ..." -Stage $failureStage -Level 'WARN'
  try {
    # 1. Stop any process that may have just booted from the failed new version.
    Stop-LingeringAppProcesses -RootPath $PortableRoot -PreviousElectronPid 0 -PreviousBackendPid 0

    # 2. Fast atomic rollback via __update_prev__ rename first (reverse order).
    for ($i = $swappedComponents.Count - 1; $i -ge 0; $i--) {
      $comp = $swappedComponents[$i]
      $failedSlot = "$($comp.LivePath).__update_failed__"
      if (Test-Path -LiteralPath $failedSlot) { Remove-Item -LiteralPath $failedSlot -Recurse -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $comp.LivePath) {
        Invoke-WithFileLockRetry -Label "rollback move failed $($comp.Label)" -Action {
          if ($comp.IsDirectory) { [System.IO.Directory]::Move($comp.LivePath, $failedSlot) }
          else { [System.IO.File]::Move($comp.LivePath, $failedSlot) }
        }
      }
      if (Test-Path -LiteralPath $comp.PrevPath) {
        Invoke-WithFileLockRetry -Label "rollback restore prev $($comp.Label)" -Action {
          if ($comp.IsDirectory) { [System.IO.Directory]::Move($comp.PrevPath, $comp.LivePath) }
          else { [System.IO.File]::Move($comp.PrevPath, $comp.LivePath) }
        }
      }
      if (Test-Path -LiteralPath $failedSlot) { Remove-Item -LiteralPath $failedSlot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    # 3. Verify live artifacts exist; if any missing, copy back from $backupDir.
    if ((-not (Test-Path -LiteralPath (Join-Path $pathMap.AppBackendDir 'dist\main.js'))) -and (Test-Path -LiteralPath (Join-Path $backupDir 'backend\dist'))) {
      robocopy (Join-Path $backupDir 'backend\dist') (Join-Path $pathMap.AppBackendDir 'dist') /MIR /R:5 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "Backend backup rollback failed ($LASTEXITCODE)" }
    }
    if ((-not (Test-Path -LiteralPath (Join-Path $pathMap.AppBackendDir 'package.json'))) -and (Test-Path -LiteralPath (Join-Path $backupDir 'backend\package.json'))) {
      Copy-Item -LiteralPath (Join-Path $backupDir 'backend\package.json') -Destination (Join-Path $pathMap.AppBackendDir 'package.json') -Force
    }
    if ((-not (Test-Path -LiteralPath (Join-Path $pathMap.AppFrontendDir 'index.html'))) -and (Test-Path -LiteralPath (Join-Path $backupDir 'frontend\dist'))) {
      robocopy (Join-Path $backupDir 'frontend\dist') $pathMap.AppFrontendDir /MIR /R:5 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "Frontend backup rollback failed ($LASTEXITCODE)" }
    }

    # 4. Restore PostgreSQL cluster + credentials (Electron) or SQL dump (Portable).
    if ($isElectronMode) {
      $clusterBackup = Join-Path $backupDir 'postgres-data'
      $dbData = $pathMap.DataDir
      if (-not (Test-Path -LiteralPath (Join-Path $clusterBackup 'PG_VERSION'))) {
        throw 'Cannot restore prior version: PostgreSQL snapshot missing'
      }
      $pgCtl = Join-Path $pathMap.PostgresBinDir 'pg_ctl.exe'
      [void](Stop-BundledPostgresSafe -PgCtlPath $pgCtl -DataDir $dbData -Mode 'immediate' -TimeoutSec 20)
      robocopy $clusterBackup $dbData /MIR /R:5 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "PostgreSQL rollback failed ($LASTEXITCODE)" }
      $originalPgAuth = Join-Path $backupDir 'postgres-auth.json'
      $dataPgAuthDest = Join-Path $dbData '.postgres-auth.json'
      $legacyPgAuthDest = Join-Path $pathMap.RuntimeDir '.postgres-auth.json'
      if (Test-Path -LiteralPath $originalPgAuth) {
        if (Test-Path -LiteralPath (Join-Path $clusterBackup '.postgres-auth.json')) {
          Copy-Item -LiteralPath $originalPgAuth -Destination $dataPgAuthDest -Force
          Remove-Item -LiteralPath $legacyPgAuthDest -Force -ErrorAction SilentlyContinue
        } else {
          Copy-Item -LiteralPath $originalPgAuth -Destination $legacyPgAuthDest -Force
          Remove-Item -LiteralPath $dataPgAuthDest -Force -ErrorAction SilentlyContinue
        }
      } elseif (Test-Path -LiteralPath (Join-Path $backupDir 'postgres-auth.absent')) {
        Remove-Item -LiteralPath $dataPgAuthDest -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $legacyPgAuthDest -Force -ErrorAction SilentlyContinue
      } else {
        throw 'PostgreSQL authentication snapshot marker missing; refusing incomplete rollback'
      }
      Write-Log -Msg 'Restored complete pre-update PostgreSQL cluster and credentials.' -Stage $failureStage
    } else {
      $dbBackupPath = Join-Path $backupDir 'database.sql'
      if (Test-Path -LiteralPath $dbBackupPath) {
        Write-Log -Msg "Restoring database from $dbBackupPath ..." -Stage $failureStage
        $pgRestore = Join-Path $pathMap.PostgresBinDir 'pg_restore.exe'
        if (Test-Path -LiteralPath $pgRestore) {
          $envFile = Join-Path $pathMap.ConfigDir '.env.offline'
          $envMap  = Get-EnvMap -EnvFile $envFile
          $dbPort  = Get-EnvValue -EnvMap $envMap -Key 'DB_PORT'     -Default '5432'
          $dbUser  = Get-EnvValue -EnvMap $envMap -Key 'DB_USER'     -Default 'postgres'
          $dbName  = Get-EnvValue -EnvMap $envMap -Key 'DB_NAME'     -Default 'postgres'
          $dbPass  = Get-EnvValue -EnvMap $envMap -Key 'DB_PASSWORD' -Default 'postgres'
          $env:PGPASSWORD = $dbPass
          & $pgRestore -h 127.0.0.1 -p $dbPort -U $dbUser -d $dbName --clean --if-exists $dbBackupPath
          Write-Log -Msg 'Database restored.' -Stage $failureStage
        }
      }
    }
    Write-Log -Msg 'Rollback complete. Restarting with previous version...' -Stage $failureStage
  } catch {
    $rollbackOk = $false
    $failureCode = 'UPDATE_ROLLBACK_FAILED'
    $failureTechnical = "$failureTechnical | Rollback error: $($_.Exception.Message)"
    Write-Log -Msg "CRITICAL ERROR during rollback: $($_.Exception.Message)" -Stage $failureStage -Level 'ERROR' -ErrorCode 'UPDATE_ROLLBACK_FAILED'
  }

  $finalMsgAr = Get-ArabicErrorMessage -ErrorCode $failureCode -Stage $failureStage -RolledBack $rollbackOk
  $nowUtc = (Get-Date).ToUniversalTime().ToString('o')
  [void]$script:stageHistory.Add([ordered]@{
    stage     = $failureStage
    status    = 'failed'
    at        = $nowUtc
    message   = $failureTechnical
    errorCode = $failureCode
  })
  Write-UpdaterStatus -Stage $failureStage -State $(if ($rollbackOk) { 'rolled_back' } else { 'failed' }) -ErrorCode $failureCode -ErrorMessageAr $finalMsgAr -TechnicalError $failureTechnical -RolledBack $rollbackOk
} else {
  # ── STAGE 8: restarting (Finalize version marker, clean prev slots, update self) ─
  Set-UpdaterStage -Stage 'restarting' -Message "Finalizing update v$version and cleaning staging artifacts"
  $versionFile = Join-Path $pathMap.RuntimeRunDir '.app_version'
  [System.IO.File]::WriteAllText($versionFile, $version, [System.Text.Encoding]::ASCII)
  Write-Log -Msg "Written .app_version = $version" -Stage 'restarting'

  # Update the updater itself only after health succeeds.
  $newUpdater = Join-Path $extractDir 'tools\launcher\scripts\ApplyAndRestart.ps1'
  if (Test-Path -LiteralPath $newUpdater) {
    try {
      Invoke-WithFileLockRetry -Label 'self-update ApplyAndRestart.ps1' -BackoffMs @(300, 600, 1200) -Action {
        Copy-Item -LiteralPath $newUpdater -Destination (Join-Path $PortableRoot 'tools\launcher\scripts\ApplyAndRestart.ps1') -Force
      }
    } catch {}
  }

  foreach ($comp in $swappedComponents) {
    if (Test-Path -LiteralPath $comp.PrevPath) { Remove-Item -LiteralPath $comp.PrevPath -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $comp.NewPath)  { Remove-Item -LiteralPath $comp.NewPath  -Recurse -Force -ErrorAction SilentlyContinue }
  }
  Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
}

# ── Restart ───────────────────────────────────────────────────────────────────
if ($isElectronMode) {
  if (-not $applySuccess) {
    Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    if (-not $rollbackOk) {
      Write-Log -Msg 'ERROR: Rollback incomplete. Manual recovery required.' -Stage $failureStage -Level 'ERROR' -ErrorCode 'UPDATE_ROLLBACK_FAILED'
      exit 1
    }
    Write-Log -Msg 'Restarting previous working Electron version after rollback.' -Stage $failureStage
    Start-Process -FilePath $electronExePath -WorkingDirectory $PortableRoot -WindowStyle Normal | Out-Null
    exit 1
  }
  Write-Log -Msg 'Updated Electron is already running with verified backend readiness.' -Stage 'restarting'
} else {
  if ([string]::IsNullOrWhiteSpace($NodeExe) -or -not (Test-Path -LiteralPath $NodeExe)) {
    $envFile = Join-Path $pathMap.ConfigDir '.env.offline'
    if (Test-Path -LiteralPath $envFile) {
      $envMap  = Get-EnvMap -EnvFile $envFile
      $NodeExe = Resolve-NodeExe -Paths $cmn -EnvMap $envMap
    } else {
      $NodeExe = $pathMap.BundledNodeExe
    }
  }
  if ([string]::IsNullOrWhiteSpace($BackendCwd)) { $BackendCwd = $pathMap.AppBackendDir }

  Write-Log -Msg "Starting backend: $NodeExe $BackendEntry (cwd: $BackendCwd)" -Stage 'restarting'
  $backendProc = Start-Process `
    -FilePath $NodeExe `
    -WorkingDirectory $BackendCwd `
    -ArgumentList @($BackendEntry) `
    -WindowStyle Hidden `
    -PassThru

  Write-Log -Msg "Backend process started (PID: $($backendProc.Id))" -Stage 'restarting'

  $healthUrl = "http://127.0.0.1:$BackendPort/health/live"
  Write-Log -Msg "Waiting for backend health at $healthUrl ..." -Stage 'restarting'
  $deadline = (Get-Date).AddSeconds(120)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri $healthUrl -Method Get -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
      if ([int]$r.StatusCode -eq 200) { $ready = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 800
  }
  if (-not $ready) {
    Write-Log -Msg 'ERROR: Backend did not become healthy within 120s.' -Stage 'restarting' -Level 'ERROR' -ErrorCode 'UPDATE_MIGRATION_FAILED'
    $msgAr = Get-ArabicErrorMessage -ErrorCode 'UPDATE_MIGRATION_FAILED' -Stage 'restarting' -RolledBack $false
    Write-UpdaterStatus -Stage 'restarting' -State 'failed' -ErrorCode 'UPDATE_MIGRATION_FAILED' -ErrorMessageAr $msgAr -TechnicalError 'Portable backend did not respond within 120s' -RolledBack $false
    exit 1
  }
  Write-Log -Msg 'Backend is healthy.' -Stage 'restarting'
}

# ── Cleanup & Success Record ──────────────────────────────────────────────────
Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
$doneUtc = (Get-Date).ToUniversalTime().ToString('o')
[void]$script:stageHistory.Add([ordered]@{
  stage   = 'restarting'
  status  = 'completed'
  at      = $doneUtc
  message = "Update to v$version applied and restarted successfully."
})
Write-UpdaterStatus -Stage 'restarting' -State 'succeeded' -Percent 100 -RolledBack $false
Write-Log -Msg "Update to v$version applied and restarted successfully." -Stage 'restarting'
exit 0
