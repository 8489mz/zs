#!/usr/bin/env bash
# ensure-db-roles.sh - idempotent least-privilege DB role provisioning,
# sourced by scripts/deploy/oracle-remote.sh at stage 4b (after source
# reset to the exact CI-verified SHA, before migration:list).
# Requires: TARGET_DIR, DEPLOY_SHA, stage() from the caller.
# The zs env file is the EXPLICIT path $TARGET_DIR/backend/.env only
# (/var/www/zsystems/app/backend/.env, or /var/www/zsystems/backend/.env
# when the app subdir is absent) - never searched for: the server hosts
# multiple projects and a find could pick another project's .env.
# Handles every partial state (app/migrator configured 1/0, 0/1, 0/0):
# backs up the zs .env, writes missing/invalid DATABASE_* and
# MIGRATION_DATABASE_* entries with strong server-generated passwords
# (never printed, never in argv, never committed), creates/syncs
# zs_app + zs_migrator, transfers table/sequence ownership to
# zs_migrator, sets ALTER DEFAULT PRIVILEGES FOR ROLE zs_migrator in
# favour of zs_app (deploy/scripts/db-roles.sql), then connection-tests
# both roles. Refusal guards are never weakened: a verified marker with
# env reverted still refuses, and any provisioning/verify failure exits
# before migration:list - never a silent fallback to zs_app/postgres.
stage "4b-env-parse"
# Env files are parsed with dotenv - the exact parser the app
# and the migration runner use - never sourced as shell, and
# not scraped with sed except as a node-down fallback. Sourcing /etc/zsystems/migrator.env
# died under set -e on dotenv-style spacing ("KEY = value" is
# "command not found", Deploy #617 audit), kept a trailing CR
# inside CRLF values (user "zs_migrator\r" never equals
# zs_migrator, so self-heal skipped its password sync and the
# re-verify failed), and expanded $/# inside passwords. The
# sed scrape disagreed with dotenv on export prefixes, spacing
# and inline comments, so deploy could read "unconfigured"
# while the migration runner connected as zs_app. Only the
# two MIGRATION_* keys are read from migrator.env, exported
# for the migration runner; values are never printed.
# Explicit zs env path only, set by oracle-remote.sh - never searched
# for: the server hosts multiple projects (Mahmoud 2026-12-21).
if [ "${APP_ENV_FILE:-}" != "$TARGET_DIR/backend/.env" ]; then
  echo "::error::APP_ENV_FILE must be the explicit zs env path $TARGET_DIR/backend/.env (got '${APP_ENV_FILE:-<unset>}'); refusing to guess another project's .env"
  exit 1
fi
if [ ! -f "$APP_ENV_FILE" ]; then
  echo "::error::zs env file $APP_ENV_FILE does not exist; refusing to deploy without the explicit zs .env"
  exit 1
fi
echo "app env file: $APP_ENV_FILE"
env_value_from() {
  # $1 = file, $2 = key; prints the dotenv-parsed value, or
  # nothing when the file/key is absent. Never fails the
  # deploy: a node/dotenv problem falls back to a plain
  # KEY=value scrape so role detection still works.
  [ -n "$1" ] && [ -r "$1" ] || return 0
  local parsed
  if parsed=$(ZS_ENV_FILE="$1" ZS_ENV_KEY="$2" node -e "const fs=require('fs');const file=require('dotenv').parse(fs.readFileSync(process.env.ZS_ENV_FILE));const key=process.env.ZS_ENV_KEY;if(!(key in file))process.exit(3);process.stdout.write(file[key]);" 2>/dev/null); then
    printf '%s' "$parsed"
    return 0
  fi
  sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" -e 's/[[:space:]]*$//' || true
}
env_value() {
  # $1 = key in the app env file
  env_value_from "$APP_ENV_FILE" "$1"
}
if [ -r /etc/zsystems/migrator.env ]; then
  MIGRATOR_ENV_USER="$(env_value_from /etc/zsystems/migrator.env MIGRATION_DATABASE_USER)"
  MIGRATOR_ENV_PASSWORD="$(env_value_from /etc/zsystems/migrator.env MIGRATION_DATABASE_PASSWORD)"
  if [ -n "$MIGRATOR_ENV_USER" ]; then
    MIGRATION_DATABASE_USER="$MIGRATOR_ENV_USER"
    export MIGRATION_DATABASE_USER
  fi
  if [ -n "$MIGRATOR_ENV_PASSWORD" ]; then
    MIGRATION_DATABASE_PASSWORD="$MIGRATOR_ENV_PASSWORD"
    export MIGRATION_DATABASE_PASSWORD
  fi
  unset MIGRATOR_ENV_USER MIGRATOR_ENV_PASSWORD
  echo "migrator.env present; MIGRATION_DATABASE_USER ${MIGRATION_DATABASE_USER:+parsed}${MIGRATION_DATABASE_USER:-<absent>}"
else
  echo "migrator.env absent or unreadable; no dedicated migrator credentials loaded"
fi
# Least-privilege DB roles: the app must connect as zs_app (never
# the postgres superuser, which bypasses row-level tenant guards)
# and migrations must run under a dedicated migrator role (from
# /etc/zsystems/migrator.env or backend/.env). Enforcement is
# gated on the VERIFIED state of the server, not on a flag file
# alone: making the proof mandatory before provisioning froze
# deploys (Deploy #612), and a premature /etc/zsystems/
# require-db-roles flag with env still unswitched froze them
# again (Deploy #615) while the old build kept serving. So:
# env names zs_app + migrator -> credentials must actually
# connect as non-superuser/no-bypass roles (self-healed from
# env via db-roles.sql + password sync + migrator ownership
# when they do not), then deploy itself writes the verified
# marker. Marker present but env reverted -> fail-closed.
# App switched to zs_app but migrator never configured ->
# deploy auto-provisions zs_migrator through the admin
# connection (Deploy #619: the migration runner fell back to
# zs_app, which has no CREATE/DDL rights, so migration:list
# died with empty stdout and migration:run could never work).
# Neither configured -> loud warning, deploy continues.
# Values other than user names are never printed.
env_password() {
  # $1 = key; prints the password exactly as dotenv parses it
  # (captured by the caller, never logged). MIGRATION_* already
  # loaded from /etc/zsystems/migrator.env wins, mirroring the
  # migration runner; DATABASE_* comes from the app env file.
  ZS_PW_KEY="$1" ZS_VERIFY_ENV_FILE="$APP_ENV_FILE" node -e "const fs=require('fs');const key=process.env.ZS_PW_KEY;let file={};try{if(process.env.ZS_VERIFY_ENV_FILE){file=require('dotenv').parse(fs.readFileSync(process.env.ZS_VERIFY_ENV_FILE));}}catch(e){}const v=(key.indexOf('MIGRATION_')===0&&process.env[key])?process.env[key]:(file[key]||process.env[key]||'');process.stdout.write(v);" 2>/dev/null || true
}
verify_db_credential() {
  # $1 = app|migrator; connects with the env credentials and
  # proves the role is neither superuser nor RLS-bypassing.
  ZS_VERIFY_MODE="$1" ZS_VERIFY_ENV_FILE="$APP_ENV_FILE" node <<'NODE'
const fs = require('fs');
const mode = process.env.ZS_VERIFY_MODE;
let file = {};
try {
  if (process.env.ZS_VERIFY_ENV_FILE) {
    file = require('dotenv').parse(fs.readFileSync(process.env.ZS_VERIFY_ENV_FILE));
  }
} catch (e) { /* fall through to process.env */ }
const user = mode === 'migrator'
  ? (process.env.MIGRATION_DATABASE_USER || file.MIGRATION_DATABASE_USER || '')
  : (file.DATABASE_USER || '');
const password = mode === 'migrator'
  ? (process.env.MIGRATION_DATABASE_PASSWORD || file.MIGRATION_DATABASE_PASSWORD || '')
  : (file.DATABASE_PASSWORD || '');
const host = file.DATABASE_HOST || '127.0.0.1';
const local = ['postgres', 'localhost', '127.0.0.1', '::1'].includes(String(host).toLowerCase());
const ssl = !local && file.DATABASE_SSL === 'true'
  ? { rejectUnauthorized: file.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' }
  : false;
let Client;
try {
  ({ Client } = require('pg'));
} catch (err) {
  console.error('credential check failed (' + mode + ' user=' + user + '): cannot load pg module: ' + err.message);
  process.exit(1);
}
const client = new Client({
  host,
  port: Number(file.DATABASE_PORT || 5432),
  database: file.DATABASE_NAME || 'zsystems_db',
  user,
  password,
  ssl,
  connectionTimeoutMillis: 5000,
});
client.connect()
  .then(() => client.query('SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'))
  .then((res) => {
    const row = res.rows[0] || {};
    if (row.rolsuper || row.rolbypassrls) {
      console.error('credential check failed (' + mode + ' user=' + user + '): role is superuser or bypasses RLS');
      process.exit(3);
    }
    console.log('credential verified: mode=' + mode + ' user=' + row.u + ' superuser=false bypassrls=false');
    return client.end();
  })
  .catch((err) => {
    console.error('credential check failed (' + mode + ' user=' + user + '): ' + err.message);
    process.exit(1);
  });
NODE
}
sync_role_password() {
  # $1 = role, $2 = password from env files. The password travels
  # base64-encoded on psql stdin only - never argv, never logged.
  local role="$1" pw="$2" b64
  if [ "${#pw}" -lt 12 ]; then
    echo "::error::password for $role in the env files is shorter than 12 characters; refusing to sync it to the database role"
    return 1
  fi
  b64="$(printf '%s' "$pw" | base64 | tr -d '\n')"
  printf "DO \$\$ BEGIN EXECUTE format('ALTER ROLE %%I WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD %%L', '%s', convert_from(decode('%s', 'base64'), 'UTF8')); END \$\$;\n" "$role" "$b64" \
    | sudo -n docker exec -i zsystems-postgres psql -v ON_ERROR_STOP=1 -U postgres -d "$DB_NAME" -q
}
annotation_tail() {
  # $1 = file; last lines as one workflow-command-safe line
  # (% escaped, newlines flattened, password-bearing lines
  # dropped: base64 payload and ALTER ROLE/PASSWORD error
  # context) so an ::error:: annotation - the only text
  # visible without opening the full log - carries the actual
  # stderr. Deploy #620 annotations said only
  # partial/list-empty; the cause stayed buried in the log.
  grep -vE 'decode\(|ALTER ROLE|PASSWORD' "$1" 2>/dev/null | tail -n 40 | tr '\r\n' '  ' | sed 's/%/%25/g' | cut -c1-2000 || true
}
print_redacted_log() {
  # $1 = file; same password-line redaction for the full log.
  grep -vE 'decode\(|ALTER ROLE|PASSWORD' "$1" 2>/dev/null || true
}
print_redacted_tail40() {
  # $1 = file; last 40 lines, password-bearing lines dropped, so a
  # failure log always names the cause without leaking a secret.
  grep -vE 'decode\(|ALTER ROLE|PASSWORD' "$1" 2>/dev/null | tail -n 40 || true
}
backup_and_rewrite_zs_env() {
  # Backs up the explicit zs .env once, then rewrites only the
  # DATABASE_*/MIGRATION_DATABASE_* entries passed via ZS_ENV_* process
  # env (never argv, never logged), preserving every other line.
  # DATABASE_URL, when present, has its user/password replaced in place.
  local backup="$APP_ENV_FILE.bak-$(date -u +%Y%m%d%H%M%S)"
  cp -p "$APP_ENV_FILE" "$backup" && chmod 600 "$backup" || return 1
  echo "Backed up zs env file to $backup before role provisioning"
  ZS_ENV_FILE="$APP_ENV_FILE" node <<'NODE'
const fs = require('fs');
const file = process.env.ZS_ENV_FILE;
const updates = {};
for (const key of ['DATABASE_USER','DATABASE_PASSWORD','MIGRATION_DATABASE_USER','MIGRATION_DATABASE_PASSWORD','SESSION_COOKIE_SECURE','SESSION_CSRF_SECRET','ALLOW_SESSION_ID_HEADER','CORS_ORIGINS','TENANT_ID','ACCOUNT_ID','DATABASE_SSL','DATABASE_SSL_REJECT_UNAUTHORIZED','ERROR_TRACKING_ENABLED']) {
  const v = process.env['ZS_ENV_' + key];
  if (v !== undefined && v !== '') updates[key] = v;
}
let lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
const seen = new Set();
lines = lines.map((line) => {
  const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/.exec(line);
  if (!m) return line;
  const key = m[1];
  if (key === 'DATABASE_URL' && updates.DATABASE_USER) {
    try {
      const raw = line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '');
      const url = new URL(raw);
      url.username = updates.DATABASE_USER;
      if (updates.DATABASE_PASSWORD) url.password = updates.DATABASE_PASSWORD;
      seen.add(key);
      return 'DATABASE_URL=' + url.toString();
    } catch (e) { return line; }
  }
  if (key in updates) { seen.add(key); return key + '=' + updates[key]; }
  return line;
});
for (const [key, value] of Object.entries(updates)) {
  if (!seen.has(key)) lines.push(key + '=' + value);
}
fs.writeFileSync(file, lines.join('\n').replace(/\n*$/, '\n'), { mode: 0o600 });
NODE
}
apply_db_roles_from_env() {
  # Idempotent provisioning, only ever called after env already
  # names zs_app and/or zs_migrator (operator intent to switch):
  # db-roles.sql grants, role passwords synced from env, and
  # public-schema ownership moved to zs_migrator so its DDL
  # migrations can ALTER tables created by postgres (GRANT ALL
  # alone cannot). It never switches env by itself.
  echo "Applying DB roles from env configuration (db-roles.sql + password sync + migrator ownership)..."
  local admin_err
  if ! admin_err="$(sudo -n docker exec zsystems-postgres psql -U postgres -d "$DB_NAME" -tAc 'SELECT 1' 2>&1 >/dev/null)"; then
    echo "::warning::superuser path (sudo docker exec zsystems-postgres) unavailable; cannot apply DB roles from env: $(printf '%s' "$admin_err" | tr '\r\n' '  ' | sed 's/%/%25/g' | cut -c1-400)"
    return 1
  fi
  sudo -n docker exec -i zsystems-postgres psql -v ON_ERROR_STOP=1 -U postgres -d "$DB_NAME" -q < "$TARGET_DIR/deploy/scripts/db-roles.sql" || return 1
  if [ "$APP_CONFIGURED" = "1" ]; then
    sync_role_password zs_app "$(env_password DATABASE_PASSWORD)" || return 1
  fi
  if [ "$MIGRATION_DB_USER" = "zs_migrator" ]; then
    sync_role_password zs_migrator "$(env_password MIGRATION_DATABASE_PASSWORD)" || return 1
    sudo -n docker exec -i zsystems-postgres psql -v ON_ERROR_STOP=1 -U postgres -d "$DB_NAME" -q <<'SQL' || return 1
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname, c.relkind FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
      AND pg_get_userbyid(c.relowner) <> 'zs_migrator'
      -- Serial/identity sequences follow their table owner and
      -- refuse a separate ALTER SEQUENCE OWNER; skip linked ones.
      AND NOT (c.relkind = 'S' AND EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
      ))
  LOOP
    IF r.relkind IN ('r', 'p') THEN
      EXECUTE format('ALTER TABLE public.%I OWNER TO zs_migrator', r.relname);
    ELSIF r.relkind = 'S' THEN
      EXECUTE format('ALTER SEQUENCE public.%I OWNER TO zs_migrator', r.relname);
    ELSIF r.relkind = 'v' THEN
      EXECUTE format('ALTER VIEW public.%I OWNER TO zs_migrator', r.relname);
    ELSIF r.relkind = 'm' THEN
      EXECUTE format('ALTER MATERIALIZED VIEW public.%I OWNER TO zs_migrator', r.relname);
    END IF;
  END LOOP;
  FOR r IN
    SELECT p.proname, p.prokind, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND pg_get_userbyid(p.proowner) <> 'zs_migrator'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    IF r.prokind = 'p' THEN
      EXECUTE format('ALTER PROCEDURE public.%I(%s) OWNER TO zs_migrator', r.proname, r.args);
    ELSE
      EXECUTE format('ALTER FUNCTION public.%I(%s) OWNER TO zs_migrator', r.proname, r.args);
    END IF;
  END LOOP;
  FOR r IN
    SELECT t.typname FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype = 'e'
      AND pg_get_userbyid(t.typowner) <> 'zs_migrator'
  LOOP
    EXECUTE format('ALTER TYPE public.%I OWNER TO zs_migrator', r.typname);
  END LOOP;
END $$;
SQL
  fi
}
stage "4b-db-roles"
APP_DB_USER="$(env_value DATABASE_USER)"
MIGRATION_DB_USER="${MIGRATION_DATABASE_USER:-$(env_value MIGRATION_DATABASE_USER)}"
MIGRATION_DB_PASSWORD_SET="${MIGRATION_DATABASE_PASSWORD:+yes}"
if [ -z "$MIGRATION_DB_PASSWORD_SET" ] && [ -n "$(env_value MIGRATION_DATABASE_PASSWORD)" ]; then
  MIGRATION_DB_PASSWORD_SET="yes"
fi
DB_NAME="$(env_value DATABASE_NAME)"
DB_NAME="${DB_NAME:-zsystems_db}"
REQUIRE_FLAG=0
REQUIRE_VERIFIED=0
if [ -f /etc/zsystems/require-db-roles ]; then
  REQUIRE_FLAG=1
  if grep -q '^verified ' /etc/zsystems/require-db-roles 2>/dev/null; then REQUIRE_VERIFIED=1; fi
  if [ ! -r /etc/zsystems/require-db-roles ]; then
    echo "::warning::/etc/zsystems/require-db-roles exists but is not readable by the deploy user; treating it as unverified"
  fi
fi
APP_CONFIGURED=0
if [ "$APP_DB_USER" = "zs_app" ]; then APP_CONFIGURED=1; fi
MIGRATOR_CONFIGURED=0
# Only zs_migrator with a password counts as configured: it is
# the only migrator db-roles.sql creates and the only one
# password-sync/ownership self-heal. Any other name (empty,
# zs_app, postgres, unknown) is partial and auto-provisions
# zs_migrator below instead of deadlocking in a branch whose
# apply step can never fix that user (Deploy #620).
if [ "$MIGRATION_DB_USER" = "zs_migrator" ] && [ -n "$MIGRATION_DB_PASSWORD_SET" ]; then
  MIGRATOR_CONFIGURED=1
fi
ROLES_CONFIGURED=0
if [ "$APP_CONFIGURED" = "1" ] && [ "$MIGRATOR_CONFIGURED" = "1" ]; then ROLES_CONFIGURED=1; fi
echo "DB role state: app_user='${APP_DB_USER:-<unset>}' migrator_user='${MIGRATION_DB_USER:-<unset>}' migrator_password_set=${MIGRATION_DB_PASSWORD_SET:-no} require_flag=$REQUIRE_FLAG require_verified=$REQUIRE_VERIFIED roles_configured=$ROLES_CONFIGURED"
# Deploy #623: provisioning succeeded, then migration:list died on
# SESSION_COOKIE_SECURE=false in the zs .env (CLOUD_SAAS production
# refuses it). Sweep the whole validateEnv CLOUD_SAAS-production class
# the same idempotent way (backup first, only missing/false/unsafe
# values, secrets generated on the server and never printed), so the
# next deploy does not die on the next missing key. Keys that cannot
# be derived safely (SMTP_HOST, MAIL_FROM_EMAIL) refuse named below.
ZS_ENV_SESSION_COOKIE_SECURE=""
ZS_ENV_SESSION_CSRF_SECRET=""
ZS_ENV_ALLOW_SESSION_ID_HEADER=""
ZS_ENV_CORS_ORIGINS=""
ZS_ENV_TENANT_ID=""
ZS_ENV_ACCOUNT_ID=""
ZS_ENV_DATABASE_SSL=""
ZS_ENV_DATABASE_SSL_REJECT_UNAUTHORIZED=""
ZS_ENV_ERROR_TRACKING_ENABLED=""
ENV_REPAIR_KEYS=""
if [ "$(env_value NODE_ENV)" = "production" ] && [ "$(env_value APP_MODE)" = "CLOUD_SAAS" ]; then
  if [ "$(env_value SESSION_COOKIE_SECURE)" != "true" ]; then
    ZS_ENV_SESSION_COOKIE_SECURE="true"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS SESSION_COOKIE_SECURE"
  fi
  CSRF_EXISTING="$(env_value SESSION_CSRF_SECRET)"
  if [ "${#CSRF_EXISTING}" -lt 32 ] || printf '%s' "$CSRF_EXISTING" | grep -qiE '^(change[-_ ]?me|placeholder|example|secret|password|test|dev)[-_a-z0-9]*$'; then
    ZS_ENV_SESSION_CSRF_SECRET="$(openssl rand -hex 32)"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS SESSION_CSRF_SECRET"
  fi
  unset CSRF_EXISTING
  if [ "$(env_value ALLOW_SESSION_ID_HEADER)" = "true" ]; then
    ZS_ENV_ALLOW_SESSION_ID_HEADER="false"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS ALLOW_SESSION_ID_HEADER"
  fi
  CORS_EXISTING="$(env_value CORS_ORIGINS)"
  if [ -z "$CORS_EXISTING" ] || printf '%s' "$CORS_EXISTING" | grep -qiE '(^|,)[[:space:]]*(\*|https?://(localhost|127\.0\.0\.1))'; then
    ZS_ENV_CORS_ORIGINS="https://app.zsystemai.com"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS CORS_ORIGINS"
  fi
  unset CORS_EXISTING
  TENANT_EXISTING="$(env_value TENANT_ID)"
  case "$TENANT_EXISTING" in ""|default|replace-me|replace-me-tenant-id)
    PLATFORM_TENANT_EXISTING="$(env_value PLATFORM_TENANT_ID)"
    if [ -n "$PLATFORM_TENANT_EXISTING" ]; then
      ZS_ENV_TENANT_ID="$PLATFORM_TENANT_EXISTING"; TENANT_EXISTING="$PLATFORM_TENANT_EXISTING"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS TENANT_ID"
    fi
    unset PLATFORM_TENANT_EXISTING ;;
  esac
  ACCOUNT_EXISTING="$(env_value ACCOUNT_ID)"
  case "$ACCOUNT_EXISTING" in ""|default|replace-me|replace-me-account-id)
    if [ -n "$TENANT_EXISTING" ]; then
      ZS_ENV_ACCOUNT_ID="$TENANT_EXISTING:main"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS ACCOUNT_ID"
    fi ;;
  esac
  unset TENANT_EXISTING ACCOUNT_EXISTING
  DB_HOST_EXISTING="$(env_value DATABASE_HOST)"
  case "$DB_HOST_EXISTING" in postgres|localhost|127.0.0.1|::1|"") ;;
    *)
      if [ "$(env_value DATABASE_SSL)" != "true" ]; then
        ZS_ENV_DATABASE_SSL="true"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS DATABASE_SSL"
      fi
      if [ "$(env_value DATABASE_SSL_REJECT_UNAUTHORIZED)" != "true" ]; then
        ZS_ENV_DATABASE_SSL_REJECT_UNAUTHORIZED="true"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS DATABASE_SSL_REJECT_UNAUTHORIZED"
      fi ;;
  esac
  unset DB_HOST_EXISTING
  if [ "$(env_value ERROR_TRACKING_ENABLED)" = "true" ] && [ -z "$(env_value SENTRY_DSN)" ]; then
    ZS_ENV_ERROR_TRACKING_ENABLED="false"; ENV_REPAIR_KEYS="$ENV_REPAIR_KEYS ERROR_TRACKING_ENABLED"
  fi
  MISSING_ENV_KEYS=""
  if [ -z "$(env_value SMTP_HOST)" ]; then MISSING_ENV_KEYS="$MISSING_ENV_KEYS SMTP_HOST"; fi
  if [ -z "$(env_value MAIL_FROM_EMAIL)" ]; then MISSING_ENV_KEYS="$MISSING_ENV_KEYS MAIL_FROM_EMAIL"; fi
  if [ -z "$ZS_ENV_TENANT_ID" ]; then
    case "$(env_value TENANT_ID)" in ""|default|replace-me|replace-me-tenant-id) MISSING_ENV_KEYS="$MISSING_ENV_KEYS TENANT_ID" ;; esac
  fi
  if [ -n "$MISSING_ENV_KEYS" ]; then
    echo "::error::zs env file $APP_ENV_FILE is missing CLOUD_SAAS production keys that cannot be derived safely:$MISSING_ENV_KEYS ; refusing to migrate or swap. Set them in $APP_ENV_FILE, then redeploy."
    exit 1
  fi
  unset MISSING_ENV_KEYS
fi
if [ -n "$ENV_REPAIR_KEYS" ]; then
  echo "::warning::repairing CLOUD_SAAS production env keys in $APP_ENV_FILE (backup first, values never logged):$ENV_REPAIR_KEYS"
fi
apply_env_repairs() {
  [ -n "$ENV_REPAIR_KEYS" ] || return 0
  ZS_ENV_SESSION_COOKIE_SECURE="$ZS_ENV_SESSION_COOKIE_SECURE" ZS_ENV_SESSION_CSRF_SECRET="$ZS_ENV_SESSION_CSRF_SECRET" ZS_ENV_ALLOW_SESSION_ID_HEADER="$ZS_ENV_ALLOW_SESSION_ID_HEADER" ZS_ENV_CORS_ORIGINS="$ZS_ENV_CORS_ORIGINS" ZS_ENV_TENANT_ID="$ZS_ENV_TENANT_ID" ZS_ENV_ACCOUNT_ID="$ZS_ENV_ACCOUNT_ID" ZS_ENV_DATABASE_SSL="$ZS_ENV_DATABASE_SSL" ZS_ENV_DATABASE_SSL_REJECT_UNAUTHORIZED="$ZS_ENV_DATABASE_SSL_REJECT_UNAUTHORIZED" ZS_ENV_ERROR_TRACKING_ENABLED="$ZS_ENV_ERROR_TRACKING_ENABLED" backup_and_rewrite_zs_env
}
if [ "$ROLES_CONFIGURED" = "1" ]; then
  if ! apply_env_repairs; then
    echo "::error::could not back up and repair CLOUD_SAAS production env keys in $APP_ENV_FILE; refusing to migrate or swap"
    exit 1
  fi
  if ! verify_db_credential app || ! verify_db_credential migrator; then
    echo "::warning::configured DB role credentials do not verify yet; applying roles from env and re-checking"
    if ! apply_db_roles_from_env; then
      echo "::error::DB roles are configured in env (app=zs_app, migrator='$MIGRATION_DB_USER') but could not be applied on the server; refusing to migrate or swap, the previous build keeps running. Fix the role passwords in backend/.env + /etc/zsystems/migrator.env or run deploy/scripts/db-roles.sql as postgres, then redeploy."
      exit 1
    fi
  else
    apply_db_roles_from_env || echo "::warning::db-roles grant/ownership refresh failed; credentials verified, continuing (a future DDL migration may still need the ownership transfer)"
  fi
  if ! verify_db_credential app || ! verify_db_credential migrator; then
    echo "::error::DB role credentials still do not verify after applying roles from env; refusing to migrate or swap, the previous build keeps running. Check backend/.env DATABASE_USER=zs_app password and /etc/zsystems/migrator.env against the database roles."
    exit 1
  fi
  echo "DB roles verified: app=zs_app, migrator=$MIGRATION_DB_USER (both connect, non-superuser, no RLS bypass)"
  if printf 'verified %s %s\n' "$DEPLOY_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" | sudo -n tee /etc/zsystems/require-db-roles > /dev/null 2>&1; then
    echo "Recorded verified DB-role enforcement marker /etc/zsystems/require-db-roles"
  else
    echo "::warning::could not write the /etc/zsystems/require-db-roles verified marker; enforcement still applies whenever env names zs_app + migrator"
  fi
elif [ "$REQUIRE_VERIFIED" = "1" ]; then
  echo "::error::DB roles were verified on this server before (marker /etc/zsystems/require-db-roles) but env no longer names zs_app + a dedicated migrator (app='${APP_DB_USER:-<unset>}', migrator='${MIGRATION_DB_USER:-<unset>}'); refusing to deploy as a privileged role. Restore backend/.env DATABASE_USER=zs_app and /etc/zsystems/migrator.env."
  exit 1
else
  # Any partial state (1/0 = Deploy #617/#619/#620, 0/1, 0/0):
  # complete BOTH sides idempotently through the admin connection.
  # Known state #617/#619: app_configured=1 migrator_configured=0.
  # #619 gated on an EMPTY migrator user only, so #620 (non-empty but
  # invalid migrator) fell through and migration:list ran as zs_app
  # and died empty. Missing/invalid MIGRATION_* (or DATABASE_*) entries
  # are written to the explicit zs .env after a backup, with strong
  # passwords generated on the server at runtime - never printed,
  # never in argv, never committed. Existing valid credentials are
  # kept. Then db-roles.sql + password sync + ownership transfer +
  # ALTER DEFAULT PRIVILEGES FOR ROLE zs_migrator, and BOTH roles are
  # connection-tested before migration:list. Any failure refuses the
  # deploy named - never a silent fallback to zs_app/postgres, and
  # zs_app never gains DDL/CREATE.
  echo "::warning::DB roles only partially configured (app_configured=$APP_CONFIGURED migrator_configured=$MIGRATOR_CONFIGURED app_user='${APP_DB_USER:-<unset>}' migrator_user='${MIGRATION_DB_USER:-<unset>}' migrator_password_set=${MIGRATION_DB_PASSWORD_SET:-no}); auto-provisioning zs_app + zs_migrator via the admin connection so migration:list/run never fall back to a privileged or DDL-less role"
  APP_PW_EXISTING="$(env_password DATABASE_PASSWORD)"
  ZS_ENV_DATABASE_USER=""
  ZS_ENV_DATABASE_PASSWORD=""
  ZS_ENV_MIGRATION_DATABASE_USER=""
  ZS_ENV_MIGRATION_DATABASE_PASSWORD=""
  if [ "$APP_CONFIGURED" != "1" ] || [ "${#APP_PW_EXISTING}" -lt 12 ]; then
    ZS_ENV_DATABASE_USER="zs_app"
    ZS_ENV_DATABASE_PASSWORD="$(openssl rand -hex 24)"
  fi
  unset APP_PW_EXISTING
  if [ "$MIGRATOR_CONFIGURED" != "1" ]; then
    ZS_ENV_MIGRATION_DATABASE_USER="zs_migrator"
    ZS_ENV_MIGRATION_DATABASE_PASSWORD="$(openssl rand -hex 24)"
    MIGRATION_DATABASE_USER="zs_migrator"
    MIGRATION_DATABASE_PASSWORD="$ZS_ENV_MIGRATION_DATABASE_PASSWORD"
    export MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD
  fi
  if [ -n "$ZS_ENV_DATABASE_USER" ] || [ -n "$ZS_ENV_MIGRATION_DATABASE_USER" ] || [ -n "$ENV_REPAIR_KEYS" ]; then
    if ! ZS_ENV_DATABASE_USER="$ZS_ENV_DATABASE_USER" ZS_ENV_DATABASE_PASSWORD="$ZS_ENV_DATABASE_PASSWORD" ZS_ENV_MIGRATION_DATABASE_USER="$ZS_ENV_MIGRATION_DATABASE_USER" ZS_ENV_MIGRATION_DATABASE_PASSWORD="$ZS_ENV_MIGRATION_DATABASE_PASSWORD" ZS_ENV_SESSION_COOKIE_SECURE="$ZS_ENV_SESSION_COOKIE_SECURE" ZS_ENV_SESSION_CSRF_SECRET="$ZS_ENV_SESSION_CSRF_SECRET" ZS_ENV_ALLOW_SESSION_ID_HEADER="$ZS_ENV_ALLOW_SESSION_ID_HEADER" ZS_ENV_CORS_ORIGINS="$ZS_ENV_CORS_ORIGINS" ZS_ENV_TENANT_ID="$ZS_ENV_TENANT_ID" ZS_ENV_ACCOUNT_ID="$ZS_ENV_ACCOUNT_ID" ZS_ENV_DATABASE_SSL="$ZS_ENV_DATABASE_SSL" ZS_ENV_DATABASE_SSL_REJECT_UNAUTHORIZED="$ZS_ENV_DATABASE_SSL_REJECT_UNAUTHORIZED" ZS_ENV_ERROR_TRACKING_ENABLED="$ZS_ENV_ERROR_TRACKING_ENABLED" backup_and_rewrite_zs_env; then
      echo "::error::could not back up and rewrite the explicit zs env file $APP_ENV_FILE for role provisioning; refusing to migrate or swap, the previous build keeps running"
      exit 1
    fi
    echo "Wrote provisioned DATABASE_*/MIGRATION_DATABASE_* entries to $APP_ENV_FILE (values never logged)"
  fi
  unset ZS_ENV_DATABASE_USER ZS_ENV_DATABASE_PASSWORD ZS_ENV_MIGRATION_DATABASE_USER ZS_ENV_MIGRATION_DATABASE_PASSWORD ZS_ENV_SESSION_COOKIE_SECURE
  APP_CONFIGURED=1
  MIGRATOR_CONFIGURED=1
  MIGRATION_DB_USER="zs_migrator"
  MIGRATION_DB_PASSWORD_SET="yes"
  # Also persist migrator credentials to /etc/zsystems/migrator.env
  # (mode 600) when writable; the zs .env copy above is the durable
  # record either way, so the verified marker can be written safely.
  if sudo -n mkdir -p /etc/zsystems 2>/dev/null \
    && printf 'MIGRATION_DATABASE_USER=zs_migrator\nMIGRATION_DATABASE_PASSWORD=%s\n' "$MIGRATION_DATABASE_PASSWORD" | sudo -n tee /etc/zsystems/migrator.env > /dev/null 2>&1 \
    && sudo -n chmod 600 /etc/zsystems/migrator.env 2>/dev/null; then
    echo "Persisted migrator credentials to /etc/zsystems/migrator.env (mode 600)"
  else
    echo "::warning::could not persist /etc/zsystems/migrator.env; migrator credentials are persisted in $APP_ENV_FILE instead"
  fi
  AUTO_PROVISION_LOG="$(mktemp /tmp/zsystems-auto-provision-XXXXXX.log)"
  if ! apply_db_roles_from_env > "$AUTO_PROVISION_LOG" 2>&1; then
    print_redacted_tail40 "$AUTO_PROVISION_LOG"
    echo "::error::auto-provisioning zs_app/zs_migrator failed: $(annotation_tail "$AUTO_PROVISION_LOG") ; refusing to migrate or swap, the previous build keeps running"
    exit 1
  fi
  print_redacted_tail40 "$AUTO_PROVISION_LOG"
  if ! verify_db_credential app > "$AUTO_PROVISION_LOG" 2>&1 || ! verify_db_credential migrator >> "$AUTO_PROVISION_LOG" 2>&1; then
    print_redacted_tail40 "$AUTO_PROVISION_LOG"
    echo "::error::DB role credentials do not verify after auto-provisioning: $(annotation_tail "$AUTO_PROVISION_LOG") ; refusing to migrate or swap, the previous build keeps running. Check $APP_ENV_FILE DATABASE_USER=zs_app against the database role."
    exit 1
  fi
  print_redacted_tail40 "$AUTO_PROVISION_LOG"
  echo "DB roles verified: app=zs_app, migrator=zs_migrator (auto-provisioned; both connect, non-superuser, no RLS bypass)"
  if printf 'verified %s %s\n' "$DEPLOY_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" | sudo -n tee /etc/zsystems/require-db-roles > /dev/null 2>&1; then
    echo "Recorded verified DB-role enforcement marker /etc/zsystems/require-db-roles"
  else
    echo "::warning::could not write the /etc/zsystems/require-db-roles verified marker; enforcement still applies whenever env names zs_app + migrator"
  fi
fi
# Kysely runs a whole `migration:run` batch in ONE transaction (kysely
# 0.28 Migrator wraps the run when the adapter supports transactional
# DDL, and this repo never sets disableTransactions), so a failed
# migrate normally leaves nothing applied. The trap below still
# verifies that instead of assuming it: a migration that escapes the
# transaction, or a healthy migrate followed by an unhealthy build,
# is what the revert loop and the backup restore are for.
