Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. "$PSScriptRoot/../lib/Common.ps1"

$paths = Get-PathMap
$logName = 'launcher-backup.log'

try {
  $envFile = Ensure-EnvFile -Paths $paths
  $envMap = Get-EnvMap -EnvFile $envFile

  Assert-PostgresRuntime -Paths $paths

  $dbPort = Get-EnvValue -EnvMap $envMap -Key 'DB_PORT' -Default '5432'
  $dbUser = Get-EnvValue -EnvMap $envMap -Key 'DB_USER' -Default 'postgres'
  $dbPass = Get-EnvValue -EnvMap $envMap -Key 'DB_PASSWORD' -Default ''
  $dbName = Get-EnvValue -EnvMap $envMap -Key 'DB_NAME' -Default 'zs_offline'

  # Electron's bundled PostgreSQL rotates the legacy default password on first boot.
  # Read its locally provisioned credentials instead of assuming the public 'postgres' value.
  $electronAuthPath = Join-Path $paths.RuntimeDir '.postgres-auth.json'
  if (Test-Path $electronAuthPath) {
    $electronAuth = Get-Content $electronAuthPath -Raw | ConvertFrom-Json
    if ([string]::IsNullOrWhiteSpace([string]$electronAuth.password)) {
      throw 'Electron PostgreSQL credential file is invalid'
    }
    $dbPort = '5444'
    $dbUser = 'postgres'
    $dbName = 'zs_offline'
    $dbPass = [string]$electronAuth.password
  }

  if ([string]::IsNullOrWhiteSpace($dbPass)) {
    throw 'Database password not found: start the desktop app once (creates .postgres-auth.json) or set DB_PASSWORD in the env file'
  }
  $pgDump = Join-Path $paths.PostgresBinDir 'pg_dump.exe'
  if (-not (Test-Path $pgDump)) {
    throw "PostgreSQL runtime binary missing: $pgDump"
  }

  $backupDir = Join-Path $paths.Root 'backups'
  Ensure-Directory -Path $backupDir

  $fileName = 'zs-backup-{0}.dump' -f (Get-Date -Format 'yyyyMMdd-HHmmss')
  $backupFile = Join-Path $backupDir $fileName

  $env:PGPASSWORD = $dbPass
  & $pgDump -Fc -h 127.0.0.1 -p $dbPort -U $dbUser -d $dbName -f $backupFile
  if ($LASTEXITCODE -ne 0) {
    throw "pg_dump failed with exit code $LASTEXITCODE"
  }

  Write-LauncherLog -Paths $paths -Name $logName -Message "Backup created: $backupFile"
  Write-Host "Backup created successfully: $backupFile"
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
} catch {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  Write-LauncherLog -Paths $paths -Name $logName -Message ("Backup failed: " + $_.Exception.Message)
  Write-Error $_.Exception.Message
  exit 1
}

