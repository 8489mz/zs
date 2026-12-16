# ZSystems Maintenance & Emergency Tool (ZMT) - PowerShell fallback.
# Behaviour mirrors scripts/zmt.cjs + scripts/zmt-core.cjs.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Host.UI.RawUI.WindowTitle = 'ZSystems System Maintenance & Emergency Tool (ZMT)'
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$baseDir = Split-Path -Parent $scriptDir
$script:Kind = 'electron'
$script:InstallRoot = $baseDir
$electronMarkers = (Test-Path (Join-Path $baseDir 'ZSystems POS.exe')) -or (Test-Path (Join-Path $baseDir 'resources\app.asar.unpacked'))
$portableMarkers = (Test-Path (Join-Path $baseDir 'app\backend')) -or (Test-Path (Join-Path $baseDir 'config\.env.offline.template')) -or (Test-Path (Join-Path $baseDir 'config\.env.offline'))
if (-not $electronMarkers -and $portableMarkers) {
  $script:Kind = 'portable'
} elseif (-not $electronMarkers -and -not $portableMarkers -and ((Test-Path (Join-Path $baseDir 'portable\runtime')) -or (Test-Path (Join-Path $baseDir 'portable\config')))) {
  $script:Kind = 'portable'
  $script:InstallRoot = Join-Path $baseDir 'portable'
}
$script:RuntimeDir = Join-Path $script:InstallRoot 'runtime'
$script:DataDir = Join-Path $script:RuntimeDir 'data'
$script:LogsDir = Join-Path $script:RuntimeDir 'logs'
$script:RunDir = Join-Path $script:RuntimeDir 'run'
$script:BackupsDir = Join-Path $script:RuntimeDir 'backups'
$script:PgBinDir = Join-Path $script:RuntimeDir 'postgres\bin'
if ($script:Kind -eq 'electron') {
  $script:BackendDir = Join-Path $script:InstallRoot 'resources\app.asar.unpacked\electron\backend'
  $script:FrontendDir = Join-Path $script:InstallRoot 'resources\app.asar.unpacked\dist'
} else {
  $script:BackendDir = Join-Path $script:InstallRoot 'app\backend'
  $script:FrontendDir = Join-Path $script:InstallRoot 'app\frontend'
}
$script:ExePath = Join-Path $script:InstallRoot 'ZSystems POS.exe'

function Write-ZmtLog([string]$Line) {
  try {
    if (-not (Test-Path $script:LogsDir)) { New-Item -ItemType Directory -Path $script:LogsDir -Force | Out-Null }
    Add-Content -Path (Join-Path $script:LogsDir 'zmt.log') -Value ("[{0}] {1}" -f (Get-Date).ToUniversalTime().ToString('o'), $Line) -Encoding UTF8
  } catch {}
}
function Normalize-WinPath([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
  return $Value.Trim().Replace('/', '\').TrimEnd('\').ToLowerInvariant()
}
function Test-PathInside([string]$Candidate, [string]$Root) {
  $c = Normalize-WinPath $Candidate
  $r = Normalize-WinPath $Root
  return ($c -and $r -and ($c -eq $r -or $c.StartsWith($r + '\')))
}
function Quote-Arg([string]$Value) {
  if ($Value -notmatch '[\s"]') { return $Value }
  return '"' + ($Value -replace '"', '\"') + '"'
}
function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$File,
    [string[]]$Arguments = @(),
    [hashtable]$Environment = $null,
    [int]$TimeoutSeconds = 0
  )
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.Arguments = (($Arguments | ForEach-Object { Quote-Arg $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  if ($Environment) {
    foreach ($key in @($psi.EnvironmentVariables.Keys)) {
      if ($key.ToUpperInvariant().StartsWith('PG')) { $psi.EnvironmentVariables.Remove($key) }
    }
    foreach ($key in $Environment.Keys) { $psi.EnvironmentVariables[$key] = [string]$Environment[$key] }
  }
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()
  if ($TimeoutSeconds -gt 0) {
    if (-not $proc.WaitForExit($TimeoutSeconds * 1000)) {
      try { $proc.Kill() } catch {}
      throw "Command timed out after $TimeoutSeconds seconds: $File"
    }
  } else {
    $proc.WaitForExit()
  }
  return [pscustomobject]@{
    Status = $proc.ExitCode
    Stdout = $stdoutTask.Result
    Stderr = $stderrTask.Result
  }
}
function Invoke-Checked {
  param([string]$File, [string[]]$Arguments, [hashtable]$Environment, [string]$Label, [int]$TimeoutSeconds = 0)
  $result = Invoke-Native -File $File -Arguments $Arguments -Environment $Environment -TimeoutSeconds $TimeoutSeconds
  if ($result.Status -ne 0) {
    $detail = (($result.Stderr + "`n" + $result.Stdout).Trim() -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 5) -join ' | '
    throw "$Label failed: $detail"
  }
  return $result
}
function Get-ProcessDepth($Process, [hashtable]$ByPid) {
  $depth = 0
  $current = $Process
  $seen = @{}
  while ($current -and $ByPid.ContainsKey([int]$current.ParentPid) -and -not $seen.ContainsKey([int]$current.Pid)) {
    $seen[[int]$current.Pid] = $true
    $depth++
    $current = $ByPid[[int]$current.ParentPid]
  }
  return $depth
}
function Get-ClassifiedProcesses {
  $raw = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $list = @($raw | ForEach-Object {
    [pscustomobject]@{
      Pid = [int]$_.ProcessId
      ParentPid = [int]$_.ParentProcessId
      Name = [string]$_.Name
      ExecutablePath = [string]$_.ExecutablePath
      CommandLine = [string]$_.CommandLine
    }
  } | Where-Object { $_.Pid -gt 0 })
  $byPid = @{}
  foreach ($p in $list) { $byPid[$p.Pid] = $p }
  $protected = @{}
  $cursor = $byPid[[int]$PID]
  while ($cursor -and -not $protected.ContainsKey($cursor.Pid)) {
    $protected[$cursor.Pid] = $true
    $cursor = $byPid[$cursor.ParentPid]
  }
  $grew = $true
  while ($grew) {
    $grew = $false
    foreach ($p in $list) {
      if ($protected.ContainsKey($p.ParentPid) -and -not $protected.ContainsKey($p.Pid)) {
        $protected[$p.Pid] = $true
        $grew = $true
      }
    }
  }
  $trackedPids = @{}
  foreach ($pidName in @('backend.pid','frontend.pid')) {
    $pidFile = Join-Path $script:RunDir $pidName
    if (Test-Path $pidFile) {
      $parsedPid = 0
      if ([int]::TryParse((Get-Content $pidFile -Raw).Trim(), [ref]$parsedPid) -and $parsedPid -gt 0) {
        $trackedPids[$parsedPid] = $true
      }
    }
  }
  $targets = @()
  $database = @()
  $blockers = @()
  foreach ($p in $list) {
    if ($protected.ContainsKey($p.Pid)) { continue }
    $name = $p.Name.ToLowerInvariant()
    $exe = Normalize-WinPath $p.ExecutablePath
    $cmd = Normalize-WinPath $p.CommandLine
    $exeInRoot = Test-PathInside $exe $script:InstallRoot
    $cmdInRoot = $cmd.Contains((Normalize-WinPath $script:InstallRoot))
    $isZmt = $cmd.Contains('\scripts\zmt.cjs') -or $cmd.Contains('\scripts\zmt.ps1')
    $isUpdater = $cmd.Contains('applyandrestart.ps1') -or $cmd.Contains('apply-update.ps1')
    $isPgTool = @('pg_ctl.exe','psql.exe','vacuumdb.exe','reindexdb.exe','pg_dump.exe','pg_restore.exe') -contains $name
    if ((($isZmt -or $isPgTool) -and ($exeInRoot -or $cmdInRoot)) -or $isUpdater) {
      $blockers += $p
      continue
    }
    if ($name -eq 'postgres.exe' -and ($exeInRoot -or $cmd.Contains((Normalize-WinPath $script:DataDir)))) {
      $database += $p
      continue
    }
    $isElectronExe = (($name -eq 'zsystems pos.exe') -or ($name -eq 'electron.exe')) -and $exeInRoot
    $backendCommand = $cmd.Contains('electron\backend\dist\main.js') -or
      $cmd.Contains('app\backend\dist\main.js') -or
      $cmd.Contains('dist\main.js') -or
      $cmd.Contains('dist\database\migrate.js') -or
      $cmd.Contains('serve-frontend')
    $isBackendNode = ($name -eq 'node.exe') -and $backendCommand -and
      ($exeInRoot -or $cmdInRoot -or $trackedPids.ContainsKey($p.Pid))
    if ($isElectronExe -or $isBackendNode) { $targets += $p }
  }
  $grew = $true
  while ($grew) {
    $grew = $false
    $targetPids = @{}
    foreach ($p in $targets) { $targetPids[$p.Pid] = $true }
    foreach ($p in $list) {
      if ($protected.ContainsKey($p.Pid) -or $targetPids.ContainsKey($p.Pid)) { continue }
      if (@($database | Where-Object { $_.Pid -eq $p.Pid }).Count) { continue }
      if (@($blockers | Where-Object { $_.Pid -eq $p.Pid }).Count) { continue }
      if ($targetPids.ContainsKey($p.ParentPid)) {
        $targets += $p
        $grew = $true
      }
    }
  }
  $targets = @($targets | Sort-Object @{ Expression = { Get-ProcessDepth $_ $byPid }; Descending = $true }, @{ Expression = { $_.Pid }; Descending = $true })
  return [pscustomobject]@{ Targets = $targets; Database = $database; Blockers = $blockers }
}
function Assert-AppClosed {
  $state = Get-ClassifiedProcesses
  if ($state.Blockers.Count) {
    throw "Another ZMT/updater process is active (PID $($state.Blockers.Pid -join ', ')); wait for it to finish"
  }
  if ($state.Targets.Count) {
    throw "ZSystems is still running for this install: $(($state.Targets | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ', ')"
  }
  return $state
}
function Read-EnvFile([string]$File) {
  $values = @{}
  if (-not (Test-Path $File)) { return $values }
  foreach ($line in [System.IO.File]::ReadAllLines($File)) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    $parts = $trimmed -split '=', 2
    if ($parts.Count -eq 2) { $values[$parts[0].Trim()] = $parts[1].Trim().Trim('"') }
  }
  return $values
}
function Get-DatabaseConfig {
  $dataAuth = Join-Path $script:DataDir '.postgres-auth.json'
  $legacyAuth = Join-Path $script:RuntimeDir '.postgres-auth.json'
  $authPath = $null
  if (Test-Path $dataAuth) { $authPath = $dataAuth } elseif (Test-Path $legacyAuth) { $authPath = $legacyAuth }
  if ($script:Kind -eq 'electron' -or $authPath) {
    $candidates = @('postgres')
    if ($authPath) {
      try { $auth = Get-Content $authPath -Raw | ConvertFrom-Json } catch { throw "PostgreSQL credential file is corrupted: $authPath" }
      if (-not ([string]$auth.password -eq 'postgres' -or [string]$auth.password -match '^[a-f0-9]{48}$')) {
        throw "PostgreSQL credential file is invalid: $authPath"
      }
      $candidates = @([string]$auth.password)
      if ($auth.PSObject.Properties['pendingPassword'] -and $auth.pendingPassword) {
        if ([string]$auth.pendingPassword -notmatch '^[a-f0-9]{48}$') { throw "PostgreSQL pending credential is invalid: $authPath" }
        if ($candidates -notcontains [string]$auth.pendingPassword) { $candidates += [string]$auth.pendingPassword }
      }
    }
    return [pscustomobject]@{ Host = '127.0.0.1'; Port = '5444'; User = 'postgres'; Database = 'zs_offline'; PasswordCandidates = $candidates }
  }
  $configPath = Join-Path $script:InstallRoot 'config\.env.offline'
  $templatePath = Join-Path $script:InstallRoot 'config\.env.offline.template'
  $env = Read-EnvFile $(if (Test-Path $configPath) { $configPath } else { $templatePath })
  $hostName = if ($env.ContainsKey('DB_HOST') -and $env.DB_HOST) { $env.DB_HOST } else { '127.0.0.1' }
  if (@('127.0.0.1','localhost','::1') -notcontains $hostName) {
    throw "ZMT only maintains this install's local PostgreSQL cluster; configured DB_HOST is $hostName"
  }
  $port = if ($env.ContainsKey('DB_PORT') -and $env.DB_PORT) { $env.DB_PORT } else { '5432' }
  $user = if ($env.ContainsKey('DB_USER') -and $env.DB_USER) { $env.DB_USER } else { 'postgres' }
  $database = if ($env.ContainsKey('DB_NAME') -and $env.DB_NAME) { $env.DB_NAME } else { 'zs_offline' }
  if ($port -notmatch '^\d+$' -or [int]$port -lt 1 -or [int]$port -gt 65535) { throw "Invalid DB_PORT in portable config: $port" }
  if ($user -notmatch '^[A-Za-z_][A-Za-z0-9_]*$' -or $database -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { throw 'Invalid DB_USER or DB_NAME in portable config' }
  $password = if ($env.ContainsKey('DB_PASSWORD') -and $env.DB_PASSWORD) { $env.DB_PASSWORD } else { 'postgres' }
  return [pscustomobject]@{ Host = '127.0.0.1'; Port = $port; User = $user; Database = $database; PasswordCandidates = @($password) }
}
function Get-PgEnv([string]$Password) {
  return @{ PGPASSWORD = $Password; PGCONNECT_TIMEOUT = '5'; PGOPTIONS = '-c lock_timeout=30000' }
}
function Get-PgCtl { return Join-Path $script:PgBinDir 'pg_ctl.exe' }
function Test-PostgresRunning {
  if (-not (Test-Path (Get-PgCtl)) -or -not (Test-Path (Join-Path $script:DataDir 'PG_VERSION'))) { return $false }
  $result = Invoke-Native -File (Get-PgCtl) -Arguments @('-D', $script:DataDir, 'status') -TimeoutSeconds 15
  return $result.Status -eq 0
}
function Stop-PostgresSafely {
  $wasRunning = Test-PostgresRunning
  if (-not $wasRunning) { return [pscustomobject]@{ WasRunning = $false; Stopped = $true } }
  $result = Invoke-Native -File (Get-PgCtl) -Arguments @('-D', $script:DataDir, 'stop', '-m', 'fast', '-w', '-t', '30') -TimeoutSeconds 45
  if ($result.Status -ne 0 -or (Test-PostgresRunning)) {
    throw "PostgreSQL did not stop safely. It was not force-killed. $($result.Stderr) $($result.Stdout)"
  }
  return [pscustomobject]@{ WasRunning = $true; Stopped = $true }
}
function Start-PostgresSafely($Config) {
  if (Test-PostgresRunning) { return $false }
  if (-not (Test-Path $script:LogsDir)) { New-Item -ItemType Directory -Path $script:LogsDir -Force | Out-Null }
  $result = Invoke-Native -File (Get-PgCtl) -Arguments @('-D', $script:DataDir, '-w', '-l', (Join-Path $script:LogsDir 'zmt_pg.log'), '-o', "-p $($Config.Port) -h 127.0.0.1", 'start') -TimeoutSeconds 60
  if ($result.Status -ne 0) { throw "PostgreSQL did not start. $($result.Stderr) $($result.Stdout)" }
  return $true
}
function Invoke-PsqlChecked($Config, [string]$Database, [string]$Sql, [string]$Label) {
  $psql = Join-Path $script:PgBinDir 'psql.exe'
  $last = $null
  foreach ($password in $Config.PasswordCandidates) {
    $result = Invoke-Native -File $psql -Arguments @('-h','127.0.0.1','-p',$Config.Port,'-U',$Config.User,'-d',$Database,'-w','-v','ON_ERROR_STOP=1','-tAc',$Sql) -Environment (Get-PgEnv $password) -TimeoutSeconds 30
    if ($result.Status -eq 0) { return $result }
    $last = $result
  }
  throw "$Label failed. $($last.Stderr) $($last.Stdout)"
}

function Invoke-Maintenance {
  $config = Get-DatabaseConfig
  Write-Host ''
  Write-Host 'Database maintenance for this install only:' -ForegroundColor Yellow
  Write-Host "  Install : $script:InstallRoot"
  Write-Host "  Data    : $script:DataDir"
  Write-Host "  Database: $($config.Database) on 127.0.0.1:$($config.Port)"
  Write-Host '  Steps   : delete expired temporary records, VACUUM ANALYZE, REINDEX DATABASE'
  Write-Host '  VACUUM ANALYZE makes dead space reusable and refreshes statistics; file size may not shrink.'
  $answer = Read-Host '>> Start maintenance? [y/N]'
  if (@('y','yes') -notcontains $answer.Trim().ToLowerInvariant()) {
    Write-Host 'Maintenance cancelled.' -ForegroundColor Gray
    return 0
  }
  $pgCtl = Get-PgCtl
  $psql = Join-Path $script:PgBinDir 'psql.exe'
  foreach ($file in @($pgCtl, $psql)) {
    if (-not (Test-Path $file)) { throw "Required PostgreSQL tool is missing: $file" }
  }
  if (-not (Test-Path (Join-Path $script:DataDir 'PG_VERSION'))) {
    throw "PostgreSQL data directory was not found for this install: $script:DataDir"
  }
  Assert-AppClosed | Out-Null
  $startedByZmt = $false
  $failure = $null
  try {
    if (-not (Test-PostgresRunning)) {
      if (-not (Test-Path $script:LogsDir)) { New-Item -ItemType Directory -Path $script:LogsDir -Force | Out-Null }
      Invoke-Checked -File $pgCtl -Arguments @('-D',$script:DataDir,'-w','-l',(Join-Path $script:LogsDir 'maint_pg.log'),'-o',"-p $($config.Port) -h 127.0.0.1",'start') -Label 'PostgreSQL start' -TimeoutSeconds 60 | Out-Null
      $startedByZmt = $true
      Write-ZmtLog "maintenance started PostgreSQL port=$($config.Port) data=$script:DataDir"
    }
    $password = $null
    $identityError = $null
    foreach ($candidate in $config.PasswordCandidates) {
      $probe = Invoke-Native -File $psql -Arguments @('-h','127.0.0.1','-p',$config.Port,'-U',$config.User,'-d','postgres','-w','-v','ON_ERROR_STOP=1','-tAc','SHOW data_directory;') -Environment (Get-PgEnv $candidate) -TimeoutSeconds 30
      if ($probe.Status -eq 0) {
        $actual = $probe.Stdout.Trim()
        if ((Normalize-WinPath $actual) -ne (Normalize-WinPath $script:DataDir)) {
          throw "Port $($config.Port) belongs to a different PostgreSQL cluster: $actual"
        }
        $password = $candidate
        break
      }
      $identityError = $probe
    }
    if (-not $password) { throw "Could not authenticate to this install's PostgreSQL cluster. $($identityError.Stderr)" }
    $env = Get-PgEnv $password
    $sessions = Invoke-Checked -File $psql -Arguments @('-h','127.0.0.1','-p',$config.Port,'-U',$config.User,'-d','postgres','-w','-v','ON_ERROR_STOP=1','-tAc',"SELECT count(*) FROM pg_stat_activity WHERE datname = '$($config.Database)' AND pid <> pg_backend_pid() AND backend_type = 'client backend';") -Environment $env -Label 'Client-session check' -TimeoutSeconds 30
    $sessionCount = 0
    if (-not [int]::TryParse($sessions.Stdout.Trim(), [ref]$sessionCount)) { throw 'Client-session check returned an invalid result' }
    if ($sessionCount -gt 0) { throw "ZSystems still has $sessionCount client session(s) connected to $($config.Database); close the program first" }
    Assert-AppClosed | Out-Null
    $tables = Invoke-Checked -File $psql -Arguments @('-h','127.0.0.1','-p',$config.Port,'-U',$config.User,'-d',$config.Database,'-w','-v','ON_ERROR_STOP=1','-tAc',"SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('sessions', 'operation_executions', 'auth_rate_limits');") -Environment $env -Label 'Cleanup table check' -TimeoutSeconds 30
    $existing = @($tables.Stdout -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $statements = @()
    if ($existing -contains 'sessions') { $statements += 'DELETE FROM sessions WHERE expires_at < NOW();' }
    if ($existing -contains 'operation_executions') { $statements += "DELETE FROM operation_executions WHERE status IN ('committed', 'failed') AND completed_at IS NOT NULL AND completed_at < NOW() - INTERVAL '30 days';" }
    if ($existing -contains 'auth_rate_limits') { $statements += "DELETE FROM auth_rate_limits WHERE reset_at < NOW() - INTERVAL '1 hour';" }
    if ($statements.Count) {
      Invoke-Checked -File $psql -Arguments @('-h','127.0.0.1','-p',$config.Port,'-U',$config.User,'-d',$config.Database,'-w','-v','ON_ERROR_STOP=1','-tAc',($statements -join "`n")) -Environment $env -Label 'Expired-record cleanup' -TimeoutSeconds 300 | Out-Null
      Write-ZmtLog 'maintenance step=cleanup result=ok'
    }
    Invoke-Checked -File $psql -Arguments @('-h','127.0.0.1','-p',$config.Port,'-U',$config.User,'-d',$config.Database,'-w','-v','ON_ERROR_STOP=1','-tAc','VACUUM (ANALYZE);') -Environment $env -Label 'VACUUM ANALYZE' | Out-Null
    Write-ZmtLog 'maintenance step=vacuum-analyze result=ok'
    Invoke-Checked -File $psql -Arguments @('-h','127.0.0.1','-p',$config.Port,'-U',$config.User,'-d','postgres','-w','-v','ON_ERROR_STOP=1','-tAc',"REINDEX DATABASE `"$($config.Database)`";") -Environment $env -Label 'REINDEX DATABASE' | Out-Null
    Write-ZmtLog 'maintenance step=reindex result=ok'
  } catch {
    $failure = $_
  }
  if ($startedByZmt) {
    try {
      Invoke-Checked -File $pgCtl -Arguments @('-D',$script:DataDir,'stop','-m','fast','-w','-t','30') -Label 'PostgreSQL stop' -TimeoutSeconds 45 | Out-Null
      Write-ZmtLog 'maintenance stopped PostgreSQL result=ok'
    } catch {
      if ($failure) { $failure = [System.Exception]::new("$($failure.Exception.Message); additionally $($_.Exception.Message)") } else { $failure = $_ }
    }
  }
  if ($failure) {
    Write-ZmtLog "maintenance result=failed error=$($failure.Exception.Message)"
    throw $failure.Exception.Message
  }
  Write-ZmtLog 'maintenance result=ok'
  Write-Host '[OK] Database maintenance completed successfully.' -ForegroundColor Green
  return 0
}

function Invoke-ForceClose {
  $state = Get-ClassifiedProcesses
  if ($state.Blockers.Count) { throw "Another ZMT/updater process is active (PID $($state.Blockers.Pid -join ', ')); wait for it to finish" }
  Write-Host ''
  Write-Host 'Force close this install only:' -ForegroundColor Yellow
  Write-Host "  Install: $script:InstallRoot"
  if ($state.Targets.Count) {
    Write-Host "  Running: $(($state.Targets | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ', ')"
  } else {
    Write-Host '  Running: no ZSystems window/backend process found'
  }
  if ($state.Database.Count) {
    Write-Host "  Database: PostgreSQL PID $($state.Database.Pid -join ', ') will be stopped safely"
  } else {
    Write-Host '  Database: PostgreSQL is not running for this install'
  }
  Write-Host 'WARNING: Any unsaved screen or invoice will be lost.' -ForegroundColor Red
  Write-Host 'Saved data will not be deleted. If an operation was in progress, check whether it was saved before entering it again.'
  $answer = Read-Host '>> Force-close ZSystems now? [y/N]'
  if (@('y','yes') -notcontains $answer.Trim().ToLowerInvariant()) {
    Write-Host 'Force close cancelled.' -ForegroundColor Gray
    return 0
  }
  Write-ZmtLog "force-close start=$((Get-Date).ToUniversalTime().ToString('o')) install=$script:InstallRoot targets=$(($state.Targets | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ',') database=$($state.Database.Pid -join ',')"
  $killed = @()
  for ($round = 0; $round -lt 3 -and $state.Targets.Count; $round++) {
    foreach ($target in $state.Targets) {
      $result = Invoke-Native -File 'taskkill.exe' -Arguments @('/PID', [string]$target.Pid, '/F') -TimeoutSeconds 15
      if ($result.Status -ne 0) {
        $detail = "$($result.Stderr) $($result.Stdout)".Trim()
        Write-ZmtLog "force-close taskkill pid=$($target.Pid) status=$($result.Status) detail=$detail"
        if ($detail -notmatch 'not found|no running instance') {
          throw "Could not force-close PID $($target.Pid). Run ZMT as the same Windows user or as Administrator. $detail"
        }
      }
      $killed += $target.Pid
      Write-ZmtLog "force-close killed pid=$($target.Pid) name=$($target.Name)"
    }
    Start-Sleep -Milliseconds 700
    $state = Get-ClassifiedProcesses
    if ($state.Blockers.Count) { throw "An updater/ZMT process appeared during force close (PID $($state.Blockers.Pid -join ', '))" }
  }
  if ($state.Targets.Count) {
    throw "ZSystems processes are still running after force close: $(($state.Targets | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ', ')"
  }
  $pg = Stop-PostgresSafely
  Write-ZmtLog "force-close postgres wasRunning=$($pg.WasRunning) stopped=$($pg.Stopped)"
  $state = Get-ClassifiedProcesses
  if ($state.Targets.Count -or $state.Database.Count) {
    $remaining = @($state.Targets + $state.Database | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ', '
    throw "Force close verification failed; still running: $remaining"
  }
  Write-ZmtLog "force-close result=ok killed=$($killed -join ',')"
  Write-Host '[OK] ZSystems is fully closed for this install. PostgreSQL was stopped safely.' -ForegroundColor Green
  $restart = Read-Host '>> Start ZSystems POS again now? [y/N]'
  if (@('y','yes') -contains $restart.Trim().ToLowerInvariant()) {
    if ($script:Kind -eq 'electron' -and (Test-Path $script:ExePath)) {
      Start-Process -FilePath $script:ExePath -WorkingDirectory $script:InstallRoot | Out-Null
      Write-ZmtLog "force-close restart requested exe=$script:ExePath"
    } else {
      $startBat = Join-Path $script:InstallRoot 'tools\launcher\Start-ZS.bat'
      if (-not (Test-Path $startBat)) { throw "Start file was not found: $startBat" }
      Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', ('start "" "' + $startBat + '"')) -WorkingDirectory $script:InstallRoot | Out-Null
      Write-ZmtLog "force-close restart requested start=$startBat"
    }
    Write-Host '[OK] ZSystems POS start requested.' -ForegroundColor Green
  }
  return 0
}

function Get-RollbackBackupInfo([string]$BackupDir) {
  $resolved = [System.IO.Path]::GetFullPath($BackupDir)
  if (-not (Test-PathInside $resolved $script:BackupsDir) -or (Normalize-WinPath $resolved) -eq (Normalize-WinPath $script:BackupsDir)) {
    throw "Rollback backup is outside this install's backup folder: $resolved"
  }
  $name = Split-Path -Leaf $resolved
  if (-not $name.StartsWith('pre-update-')) { throw "Rollback backup is not an updater pre-update backup: $name" }
  $required = @('backend\dist\main.js','backend\package.json','frontend\dist\index.html')
  if ($script:Kind -eq 'electron') { $required += 'postgres-data\PG_VERSION' } else { $required += 'database.sql' }
  $missing = @($required | Where-Object { -not (Test-Path (Join-Path $resolved $_)) })
  if ($script:Kind -eq 'electron' -and -not (Test-Path (Join-Path $resolved 'postgres-auth.json')) -and -not (Test-Path (Join-Path $resolved 'postgres-auth.absent'))) {
    $missing += 'postgres-auth.json or postgres-auth.absent'
  }
  if ($missing.Count) { throw "Rollback backup is incomplete ($name); missing: $($missing -join ', ')" }
  try { $pkg = Get-Content (Join-Path $resolved 'backend\package.json') -Raw | ConvertFrom-Json } catch { throw "Rollback backup is incomplete ($name); backend package.json is invalid" }
  $restoredVersion = [string]$pkg.version
  if ($restoredVersion -notmatch '^\d+\.\d+\.\d+$') { throw "Rollback backup is incomplete ($name); backend version is missing or invalid" }
  $attemptedVersion = ''
  if ($name -match '^pre-update-v(\d+\.\d+\.\d+)-') { $attemptedVersion = $Matches[1] }
  return [pscustomobject]@{
    Path = $resolved
    Name = $name
    RestoredVersion = $restoredVersion
    AttemptedVersion = $attemptedVersion
    LastWriteTime = (Get-Item $resolved).LastWriteTime
  }
}
function Get-RollbackBackups {
  $complete = @()
  $incomplete = @()
  if (Test-Path $script:BackupsDir) {
    foreach ($entry in Get-ChildItem $script:BackupsDir -Directory | Where-Object { $_.Name.StartsWith('pre-update-') }) {
      try { $complete += Get-RollbackBackupInfo $entry.FullName }
      catch { $incomplete += [pscustomobject]@{ Path = $entry.FullName; Name = $entry.Name; Error = $_.Exception.Message; LastWriteTime = $entry.LastWriteTime } }
    }
  }
  return [pscustomobject]@{
    Complete = @($complete | Sort-Object LastWriteTime -Descending)
    Incomplete = @($incomplete | Sort-Object LastWriteTime -Descending)
  }
}
function Get-DirectorySize([string]$Dir) {
  if (-not (Test-Path $Dir)) { return 0 }
  $sum = (Get-ChildItem $Dir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
  if ($null -eq $sum) { return 0 }
  return [int64]$sum
}
function Move-ZmtPath([string]$Source, [string]$Destination) {
  $parent = Split-Path -Parent $Destination
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  Move-Item -LiteralPath $Source -Destination $Destination -Force
}
function Copy-ZmtPath([string]$Source, [string]$Destination) {
  $parent = Split-Path -Parent $Destination
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
}
function New-UniqueDir([string]$Parent, [string]$Prefix) {
  $candidate = Join-Path $Parent $Prefix
  $suffix = 2
  while (Test-Path $candidate) {
    $candidate = Join-Path $Parent "$Prefix-$suffix"
    $suffix++
  }
  New-Item -ItemType Directory -Path $candidate -Force | Out-Null
  return $candidate
}
function Snapshot-File([string]$Source, [string]$Destination) {
  if (Test-Path $Source) { Copy-ZmtPath $Source $Destination }
  else {
    $parent = Split-Path -Parent $Destination
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Set-Content -Path "$Destination.absent" -Value 'not-present-before-zmt-rollback' -Encoding ASCII
  }
}
function Restore-SnapshotFile([string]$Snapshot, [string]$Destination) {
  if (Test-Path $Snapshot) {
    $parent = Split-Path -Parent $Destination
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Copy-Item -LiteralPath $Snapshot -Destination $Destination -Force
  } elseif (Test-Path "$Snapshot.absent") {
    Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
  }
}
function Invoke-PortableDbDump($Config, [string]$OutFile) {
  $pgDump = Join-Path $script:PgBinDir 'pg_dump.exe'
  $last = $null
  foreach ($password in $Config.PasswordCandidates) {
    $result = Invoke-Native -File $pgDump -Arguments @('-h','127.0.0.1','-p',$Config.Port,'-U',$Config.User,'-d',$Config.Database,'-w','-F','c','-f',$OutFile) -Environment (Get-PgEnv $password) -TimeoutSeconds 600
    if ($result.Status -eq 0) { return }
    $last = $result
  }
  throw "Current database snapshot failed. $($last.Stderr) $($last.Stdout)"
}
function Invoke-PortableDbRestore($Config, [string]$DumpFile) {
  $pgRestore = Join-Path $script:PgBinDir 'pg_restore.exe'
  $last = $null
  foreach ($password in $Config.PasswordCandidates) {
    $result = Invoke-Native -File $pgRestore -Arguments @('-h','127.0.0.1','-p',$Config.Port,'-U',$Config.User,'-d',$Config.Database,'-w','--clean','--if-exists','--exit-on-error',$DumpFile) -Environment (Get-PgEnv $password) -TimeoutSeconds 600
    if ($result.Status -eq 0) { return }
    $last = $result
  }
  throw "Database restore failed. $($last.Stderr) $($last.Stdout)"
}

function Invoke-Rollback {
  Assert-AppClosed | Out-Null
  $listed = Get-RollbackBackups
  if (-not $listed.Complete.Count) {
    $incomplete = if ($listed.Incomplete.Count) { " Incomplete backup(s) were refused: $($listed.Incomplete.Name -join ', ')." } else { '' }
    throw "No complete pre-update rollback backup was found in $script:BackupsDir.$incomplete"
  }
  $backup = $listed.Complete[0]
  Write-Host ''
  Write-Host 'Emergency rollback for this install only:' -ForegroundColor Yellow
  Write-Host "  Install         : $script:InstallRoot"
  Write-Host "  Backup          : $($backup.Name)"
  Write-Host "  Backup date     : $($backup.LastWriteTime)"
  Write-Host "  Version restored: $($backup.RestoredVersion)"
  if ($backup.AttemptedVersion) { Write-Host "  Update attempted: $($backup.AttemptedVersion) (this is the version in the backup folder name)" }
  if ($listed.Incomplete.Count) { Write-Host "  Incomplete backup(s) ignored: $($listed.Incomplete.Name -join ', ')" -ForegroundColor Yellow }
  Write-Host 'WARNING: Code and database will both return to the backup state.' -ForegroundColor Red
  Write-Host 'All work saved after the backup date will be lost from the live database.' -ForegroundColor Red
  Write-Host 'A snapshot of the current code and database will be kept under runtime\backups\pre-zmt-rollback-* before anything is replaced.'
  $answer = Read-Host '>> Type ROLLBACK to continue, or press Enter to cancel'
  if ($answer.Trim() -cne 'ROLLBACK') {
    Write-Host 'Rollback cancelled.' -ForegroundColor Gray
    return 0
  }
  $currentBackendDist = Join-Path $script:BackendDir 'dist'
  $currentPackage = Join-Path $script:BackendDir 'package.json'
  foreach ($required in @($currentBackendDist, $currentPackage, $script:FrontendDir, $script:DataDir)) {
    if (-not (Test-Path $required)) { throw "Current install is incomplete; missing: $required" }
  }
  $stageBytes = (Get-DirectorySize (Join-Path $backup.Path 'backend\dist')) + (Get-DirectorySize (Join-Path $backup.Path 'frontend\dist'))
  if ($script:Kind -eq 'electron') {
    $stageBytes += Get-DirectorySize (Join-Path $backup.Path 'postgres-data')
  } else {
    $stageBytes += (Get-Item (Join-Path $backup.Path 'database.sql')).Length
    $stageBytes += (Get-Item (Join-Path $backup.Path 'database.sql')).Length
  }
  $availableFreeSpace = $null
  try {
    $drive = New-Object System.IO.DriveInfo ([System.IO.Path]::GetPathRoot($script:RuntimeDir))
    $availableFreeSpace = $drive.AvailableFreeSpace
  } catch {}
  if ($null -ne $availableFreeSpace -and $availableFreeSpace -lt ($stageBytes + 100MB)) {
    throw "Not enough free disk space for a safe rollback staging copy (need $([math]::Round($stageBytes / 1MB)) MB plus 100 MB margin)"
  }
  if (-not (Test-Path $script:BackupsDir)) { New-Item -ItemType Directory -Path $script:BackupsDir -Force | Out-Null }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $snapshotDir = New-UniqueDir $script:BackupsDir "pre-zmt-rollback-$stamp"
  $stagingDir = New-UniqueDir $script:BackupsDir ".zmt-stage-$stamp"
  $manifestPath = Join-Path $snapshotDir 'zmt-rollback-manifest.json'
  $manifest = [ordered]@{
    state = 'prepared'
    createdAt = (Get-Date).ToUniversalTime().ToString('o')
    installRoot = $script:InstallRoot
    layout = $script:Kind
    sourceBackup = $backup.Path
    restoredVersion = $backup.RestoredVersion
    attemptedVersion = $backup.AttemptedVersion
  }
  $manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding UTF8
  $swapped = $false
  $databaseRestoreAttempted = $false
  $portableConfig = $null
  try {
    if ($script:Kind -eq 'electron') { Stop-PostgresSafely | Out-Null }
    Copy-ZmtPath (Join-Path $backup.Path 'backend\dist') (Join-Path $stagingDir 'backend\dist')
    Copy-ZmtPath (Join-Path $backup.Path 'frontend\dist') (Join-Path $stagingDir 'frontend\dist')
    if ($script:Kind -eq 'electron') {
      Copy-ZmtPath (Join-Path $backup.Path 'postgres-data') (Join-Path $stagingDir 'postgres-data')
    } else {
      Copy-ZmtPath (Join-Path $backup.Path 'database.sql') (Join-Path $stagingDir 'database.sql')
      $portableConfig = Get-DatabaseConfig
      Start-PostgresSafely $portableConfig | Out-Null
      Invoke-PortableDbDump $portableConfig (Join-Path $snapshotDir 'database.sql')
      if (-not (Test-Path (Join-Path $snapshotDir 'database.sql'))) {
        throw 'Current database snapshot was not created; rollback aborted before replacing files'
      }
    }
    Snapshot-File $currentPackage (Join-Path $snapshotDir 'backend\package.json')
    Snapshot-File (Join-Path $script:RunDir '.app_version') (Join-Path $snapshotDir 'markers\.app_version')
    Snapshot-File (Join-Path $script:RunDir '.update_pending') (Join-Path $snapshotDir 'markers\.update_pending')
    Snapshot-File (Join-Path $script:DataDir '.postgres-auth.json') (Join-Path $snapshotDir 'postgres-auth-data.json')
    Snapshot-File (Join-Path $script:RuntimeDir '.postgres-auth.json') (Join-Path $snapshotDir 'postgres-auth-legacy.json')
    $swapped = $true
    Move-ZmtPath $currentBackendDist (Join-Path $snapshotDir 'backend\dist')
    Move-ZmtPath $script:FrontendDir (Join-Path $snapshotDir 'frontend\dist')
    if ($script:Kind -eq 'electron') { Move-ZmtPath $script:DataDir (Join-Path $snapshotDir 'postgres-data') }
    Move-ZmtPath (Join-Path $stagingDir 'backend\dist') $currentBackendDist
    Move-ZmtPath (Join-Path $stagingDir 'frontend\dist') $script:FrontendDir
    if ($script:Kind -eq 'electron') {
      Move-ZmtPath (Join-Path $stagingDir 'postgres-data') $script:DataDir
      $backupAuth = Join-Path $backup.Path 'postgres-auth.json'
      $dataAuth = Join-Path $script:DataDir '.postgres-auth.json'
      $legacyAuth = Join-Path $script:RuntimeDir '.postgres-auth.json'
      if (Test-Path $backupAuth) {
        if (Test-Path $dataAuth) {
          Copy-Item $backupAuth $dataAuth -Force
          Remove-Item $legacyAuth -Force -ErrorAction SilentlyContinue
        } else {
          Copy-Item $backupAuth $legacyAuth -Force
          Remove-Item $dataAuth -Force -ErrorAction SilentlyContinue
        }
      } else {
        Remove-Item $dataAuth -Force -ErrorAction SilentlyContinue
        Remove-Item $legacyAuth -Force -ErrorAction SilentlyContinue
      }
    } else {
      $databaseRestoreAttempted = $true
      Invoke-PortableDbRestore $portableConfig (Join-Path $stagingDir 'database.sql')
    }
    Copy-Item (Join-Path $backup.Path 'backend\package.json') $currentPackage -Force
    if (-not (Test-Path $script:RunDir)) { New-Item -ItemType Directory -Path $script:RunDir -Force | Out-Null }
    $versionTmp = Join-Path $script:RunDir '.app_version.zmt-tmp'
    Set-Content -Path $versionTmp -Value $backup.RestoredVersion -Encoding ASCII -NoNewline
    Move-Item $versionTmp (Join-Path $script:RunDir '.app_version') -Force
    Remove-Item (Join-Path $script:RunDir '.update_pending') -Force -ErrorAction SilentlyContinue
    if ($script:Kind -eq 'electron') {
      $config = Get-DatabaseConfig
      Start-PostgresSafely $config | Out-Null
      try {
        $identity = Invoke-PsqlChecked $config 'postgres' 'SHOW data_directory;' 'Restored database identity check'
        if ((Normalize-WinPath $identity.Stdout.Trim()) -ne (Normalize-WinPath $script:DataDir)) {
          throw 'Restored PostgreSQL cluster identity does not match this install'
        }
        Invoke-PsqlChecked $config $config.Database 'SELECT 1;' 'Restored database open check' | Out-Null
      } finally {
        Stop-PostgresSafely | Out-Null
      }
    } else {
      Invoke-PsqlChecked $portableConfig $portableConfig.Database 'SELECT 1;' 'Restored database open check' | Out-Null
    }
    $manifest.state = 'complete'
    $manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding UTF8
    Write-ZmtLog "rollback result=ok backup=$($backup.Name) restoredVersion=$($backup.RestoredVersion) snapshot=$snapshotDir"
    Write-Host "[OK] Rollback completed. Active version: $($backup.RestoredVersion)" -ForegroundColor Green
    Write-Host "Current-state snapshot kept at: $snapshotDir"
    return 0
  } catch {
    $failure = $_
    if (-not $swapped) {
      $manifest.state = 'aborted-before-swap'
      $manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding UTF8
      Write-ZmtLog "rollback result=aborted-before-swap error=$($failure.Exception.Message) snapshot=$snapshotDir"
      throw $failure.Exception.Message
    }
    try {
      if ($script:Kind -eq 'electron') { Stop-PostgresSafely | Out-Null }
      $failedDir = Join-Path $snapshotDir 'failed-restore'
      if (Test-Path (Join-Path $snapshotDir 'backend\dist')) {
        if (Test-Path $currentBackendDist) { Move-ZmtPath $currentBackendDist (Join-Path $failedDir 'backend\dist') }
        Move-ZmtPath (Join-Path $snapshotDir 'backend\dist') $currentBackendDist
      }
      if (Test-Path (Join-Path $snapshotDir 'frontend\dist')) {
        if (Test-Path $script:FrontendDir) { Move-ZmtPath $script:FrontendDir (Join-Path $failedDir 'frontend\dist') }
        Move-ZmtPath (Join-Path $snapshotDir 'frontend\dist') $script:FrontendDir
      }
      if ($script:Kind -eq 'electron') {
        if (Test-Path (Join-Path $snapshotDir 'postgres-data')) {
          if (Test-Path $script:DataDir) { Move-ZmtPath $script:DataDir (Join-Path $failedDir 'postgres-data') }
          Move-ZmtPath (Join-Path $snapshotDir 'postgres-data') $script:DataDir
        }
      } elseif ($databaseRestoreAttempted) {
        Invoke-PortableDbRestore $portableConfig (Join-Path $snapshotDir 'database.sql')
      }
      Restore-SnapshotFile (Join-Path $snapshotDir 'backend\package.json') $currentPackage
      Restore-SnapshotFile (Join-Path $snapshotDir 'markers\.app_version') (Join-Path $script:RunDir '.app_version')
      Restore-SnapshotFile (Join-Path $snapshotDir 'markers\.update_pending') (Join-Path $script:RunDir '.update_pending')
      Restore-SnapshotFile (Join-Path $snapshotDir 'postgres-auth-data.json') (Join-Path $script:DataDir '.postgres-auth.json')
      Restore-SnapshotFile (Join-Path $snapshotDir 'postgres-auth-legacy.json') (Join-Path $script:RuntimeDir '.postgres-auth.json')
      $manifest.state = 'failed-restored'
      $manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding UTF8
      Write-ZmtLog "rollback result=failed-restored error=$($failure.Exception.Message) snapshot=$snapshotDir"
      throw "$($failure.Exception.Message); pre-rollback state restored from $snapshotDir"
    } catch {
      if ($_.Exception.Message -like '*pre-rollback state restored*') { throw }
      $manifest.state = 'failed-restore-incomplete'
      $manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding UTF8
      throw "$($failure.Exception.Message); CRITICAL: restoring the pre-rollback state also failed: $($_.Exception.Message); snapshot kept at $snapshotDir"
    }
  } finally {
    Remove-Item $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    if ($script:Kind -eq 'portable' -and (Test-PostgresRunning)) {
      try { Stop-PostgresSafely | Out-Null } catch { Write-ZmtLog "rollback postgres stop failed error=$($_.Exception.Message)" }
    }
  }
}

Clear-Host
Write-Host '=====================================================================' -ForegroundColor Cyan
Write-Host '       ZSystems ERP - System Maintenance & Emergency Tool (ZMT)      ' -ForegroundColor Cyan
Write-Host '=====================================================================' -ForegroundColor Cyan
Write-Host "Install: $script:InstallRoot"
$exitCode = 0
try {
  while ($true) {
    $state = Get-ClassifiedProcesses
    $running = $state.Targets.Count -gt 0
    Write-Host ''
    if ($running) {
      Write-Host "[!] ZSystems is running for this install: $(($state.Targets | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ', ')" -ForegroundColor Red
      Write-Host 'Maintenance and rollback are blocked while it is running. Force Close is available.' -ForegroundColor Yellow
    }
    if ($state.Blockers.Count) {
      Write-Host "[!] Another ZMT/updater process is active: $(($state.Blockers | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ', ')" -ForegroundColor Red
    }
    Write-Host 'Please select an action:' -ForegroundColor White
    Write-Host ''
    Write-Host "  [1] Database Maintenance (VACUUM ANALYZE + REINDEX)$(if ($running) { ' (blocked while running)' })" -ForegroundColor Green
    Write-Host "  [2] Emergency Rollback to Previous Version$(if ($running) { ' (blocked while running)' })" -ForegroundColor Yellow
    Write-Host '  [3] Force Close ZSystems' -ForegroundColor Red
    Write-Host '  [4] Exit' -ForegroundColor Gray
    Write-Host ''
    Write-Host '---------------------------------------------------------------------' -ForegroundColor Cyan
    $choice = (Read-Host '>> Select option [1-4] (Enter = Exit)').Trim()
    if ($choice -eq '' -or $choice -eq '4') {
      Write-Host 'Exiting tool...' -ForegroundColor Gray
      break
    }
    if (@('1','2','3') -notcontains $choice) {
      Write-Host 'Invalid choice. Enter 1, 2, 3, or 4.' -ForegroundColor Red
      continue
    }
    if ($running -and ($choice -eq '1' -or $choice -eq '2')) {
      Write-Host 'Close ZSystems first, or choose [3] Force Close ZSystems if it is hung.' -ForegroundColor Red
      continue
    }
    try {
      if ($choice -eq '1') { $exitCode = Invoke-Maintenance }
      elseif ($choice -eq '2') { $exitCode = Invoke-Rollback }
      elseif ($choice -eq '3') { $exitCode = Invoke-ForceClose }
    } catch {
      Write-ZmtLog "action=$choice result=failed error=$($_.Exception.Message)"
      Write-Host "[X] $($_.Exception.Message)" -ForegroundColor Red
      $exitCode = 1
    }
    break
  }
} catch {
  Write-ZmtLog "fatal error=$($_.Exception.Message)"
  Write-Host "[X] $($_.Exception.Message)" -ForegroundColor Red
  $exitCode = 1
}
Read-Host '>> Press Enter to exit' | Out-Null
exit $exitCode
