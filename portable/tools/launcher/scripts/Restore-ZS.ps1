param(
  [Parameter(Mandatory = $true)][string]$BackupFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. "$PSScriptRoot/../lib/Common.ps1"

$paths = Get-PathMap
$logName = 'launcher-restore.log'

try {
  $envFile = Ensure-EnvFile -Paths $paths
  $envMap = Get-EnvMap -EnvFile $envFile

  Assert-PostgresRuntime -Paths $paths

  if (-not (Test-Path $BackupFile)) {
    throw "Backup file not found: $BackupFile"
  }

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
  $psql = Join-Path $paths.PostgresBinDir 'psql.exe'
  $pgRestore = Join-Path $paths.PostgresBinDir 'pg_restore.exe'
  $createdb = Join-Path $paths.PostgresBinDir 'createdb.exe'

  $env:PGPASSWORD = $dbPass

  # Ensure DB exists
  $existsRaw = & $psql -h 127.0.0.1 -p $dbPort -U $dbUser -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$dbName';"
  $exists = if ($null -eq $existsRaw) { '' } else { ([string]$existsRaw).Trim() }

  if ($exists -ne '1') {
    & $createdb -h 127.0.0.1 -p $dbPort -U $dbUser $dbName
    if ($LASTEXITCODE -ne 0) {
      throw "createdb failed with exit code $LASTEXITCODE"
    }
  }

  if ($BackupFile -like '*.dump') {
    if (-not (Test-Path $pgRestore)) { throw "PostgreSQL runtime binary missing: $pgRestore" }
    & $pgRestore --clean --if-exists --no-owner -h 127.0.0.1 -p $dbPort -U $dbUser -d $dbName $BackupFile
    if ($LASTEXITCODE -ne 0) {
      throw "pg_restore failed with exit code $LASTEXITCODE"
    }
  } else {
    & $psql -h 127.0.0.1 -p $dbPort -U $dbUser -d $dbName -f $BackupFile
    if ($LASTEXITCODE -ne 0) {
      throw "psql restore failed with exit code $LASTEXITCODE"
    }
  }

  Write-LauncherLog -Paths $paths -Name $logName -Message "Restore completed from: $BackupFile"
  Write-Host "Restore completed successfully from: $BackupFile"
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
} catch {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  Write-LauncherLog -Paths $paths -Name $logName -Message ("Restore failed: " + $_.Exception.Message)
  Write-Error $_.Exception.Message
  exit 1
}
