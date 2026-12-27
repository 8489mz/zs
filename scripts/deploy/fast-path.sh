#!/usr/bin/env bash
# shellcheck disable=SC2034
# Deploy classification + fast paths (DEPLOY-14). Sourced by
# oracle-remote.sh after the source reset; runs at stage 3a
# while the previous build still serves. frontend-only swaps
# frontend/dist only (no write-block, no pm2). restart
# preflights beside the live build, then write-block + drain
# + swap both + reload, database untouched. maintenance is
# the existing flow from stage 3b (pending migrations, nginx
# apply, fast-path off, or ANY doubt). Classification is a
# read-only gate: any doubt classifies maintenance with the
# reason printed; it never fails the deploy at this stage.

ZS_DEPLOY_PATH=""
ZS_DEPLOY_REASON=""
ZS_PENDING_MIGRATIONS=""
zs_classify_gate() {
  # Read-only DB gate. Prints the migration list plus a final
  # __ZS_KYSELY_COUNT__=<n> line on stdout; reason on stderr.
  # Exit 0 = list+count read, 3 = gate condition missing,
  # 4 = list/count unreadable. Credentials are parsed with
  # dotenv (migrator.env first, then backend/.env - the same
  # priority as ensure-db-roles.sh) inside this subshell and
  # are never printed.
  local marker="${ZS_REQUIRE_DB_ROLES_FILE:-/etc/zsystems/require-db-roles}"
  if [ ! -f "$marker" ] || ! grep -q '^verified ' "$marker" 2>/dev/null; then
    echo "db-roles verified marker missing" >&2
    return 3
  fi
  (
    cd "$TARGET_DIR/backend" || exit 4
    ZS_MIGRATOR_ENV_FILE="${ZS_MIGRATOR_ENV_FILE:-/etc/zsystems/migrator.env}" \
    ZS_APP_ENV_FILE="$TARGET_DIR/backend/.env" \
    node <<'NODE'
const fs = require('fs');
const { spawnSync } = require('child_process');
function parseEnv(file) {
  try {
    return require('dotenv').parse(fs.readFileSync(file));
  } catch (e) {
    return null;
  }
}
const app = parseEnv(process.env.ZS_APP_ENV_FILE);
if (!app) { console.error('backend/.env unreadable'); process.exit(3); }
const migratorFile = parseEnv(process.env.ZS_MIGRATOR_ENV_FILE) || {};
const migUser = migratorFile.MIGRATION_DATABASE_USER || app.MIGRATION_DATABASE_USER || '';
const migPass = migratorFile.MIGRATION_DATABASE_PASSWORD || app.MIGRATION_DATABASE_PASSWORD || '';
if (app.DATABASE_USER !== 'zs_app') {
  console.error('DATABASE_USER is not zs_app'); process.exit(3);
}
if (migUser !== 'zs_migrator' || !migPass) {
  console.error('migrator credentials missing or not zs_migrator'); process.exit(3);
}
const env = { ...process.env, MIGRATION_DATABASE_USER: migUser, MIGRATION_DATABASE_PASSWORD: migPass };
const list = spawnSync('npm', ['run', '--silent', 'migration:list'], {
  cwd: process.cwd(), env, encoding: 'utf8', stdin: 'ignore',
});
if (list.status !== 0 || !list.stdout) {
  console.error('migration list unreadable'); process.exit(4);
}
process.stdout.write(list.stdout);
(async () => {
  try {
    const { Client } = require('pg');
    const host = app.DATABASE_HOST || '127.0.0.1';
    const local = ['postgres', 'localhost', '127.0.0.1', '::1'].includes(String(host).toLowerCase());
    const client = new Client({
      host,
      port: Number(app.DATABASE_PORT || 5432),
      database: app.DATABASE_NAME || 'zsystems_db',
      user: migUser,
      password: migPass,
      ssl: !local && app.DATABASE_SSL === 'true'
        ? { rejectUnauthorized: app.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' }
        : false,
      connectionTimeoutMillis: 5000,
      application_name: 'backend-migrations',
    });
    await client.connect();
    const schema = app.DATABASE_SCHEMA || 'public';
    const res = await client.query(
      'SELECT count(*)::int AS n FROM "' + schema.replace(/"/g, '') + '"."kysely_migration"',
    );
    await client.end();
    console.log('__ZS_KYSELY_COUNT__=' + res.rows[0].n);
  } catch (e) {
    console.error('kysely_migration count unreadable: ' + e.message);
    process.exit(4);
  }
})();
NODE
  ) < /dev/null
}
zs_classify_deploy() {
  # Sets ZS_DEPLOY_PATH / ZS_DEPLOY_REASON, prints both.
  local fast="${ZS_DEPLOY_FAST_PATH:-0}"
  ZS_DEPLOY_PATH="maintenance"
  if [ "$fast" != "0" ] && [ "$fast" != "1" ]; then
    ZS_DEPLOY_REASON="ZS_DEPLOY_FAST_PATH is not 0 or 1"
  elif [ "$fast" = "0" ]; then
    ZS_DEPLOY_REASON="ZS_DEPLOY_FAST_PATH=0"
  elif [ "${ZS_APPLY_NGINX:-0}" = "1" ]; then
    ZS_DEPLOY_REASON="ZS_APPLY_NGINX=1"
  else
    zs_classify_fast
  fi
  echo "deploy-path: $ZS_DEPLOY_PATH ($ZS_DEPLOY_REASON)"
}
zs_classify_fast() {
  local gate_out gate_rc applied pending kysely
  gate_out="$(zs_classify_gate 2>/tmp/zs-classify-gate.$$.log)"
  gate_rc=$?
  if [ "$gate_rc" -ne 0 ]; then
    ZS_DEPLOY_PATH="maintenance"
    ZS_DEPLOY_REASON="read-only gate: $(tail -n 1 /tmp/zs-classify-gate.$$.log 2>/dev/null)"
    rm -f /tmp/zs-classify-gate.$$.log
    return 0
  fi
  rm -f /tmp/zs-classify-gate.$$.log
  applied="$(printf '%s\n' "$gate_out" | grep -c ': applied$' || true)"
  pending="$(printf '%s\n' "$gate_out" | grep -c ': pending$' || true)"
  kysely="$(printf '%s\n' "$gate_out" | sed -n 's/^__ZS_KYSELY_COUNT__=//p' | tail -n 1)"
  ZS_PENDING_MIGRATIONS="$pending"
  if [ "${applied:-0}" -le 0 ] || [ -z "$kysely" ]; then
    ZS_DEPLOY_PATH="maintenance"
    ZS_DEPLOY_REASON="migration list empty or count missing"
    return 0
  fi
  if [ "$kysely" != "$applied" ]; then
    ZS_DEPLOY_PATH="maintenance"
    ZS_DEPLOY_REASON="database newer than build (kysely_migration=$kysely applied=$applied)"
    return 0
  fi
  if [ "${pending:-0}" -gt 0 ]; then
    ZS_DEPLOY_PATH="maintenance"
    ZS_DEPLOY_REASON="$pending pending migration(s)"
    return 0
  fi
  # No pending migrations: frontend-only or restart.
  local state_file prev_sha diff_out git_out env_now env_state
  state_file="$(zs_state_file)"
  if [ ! -f "$state_file" ]; then
    ZS_DEPLOY_PATH="restart"
    ZS_DEPLOY_REASON="release-state missing"
    return 0
  fi
  prev_sha="$(zs_state_get current_sha)"
  diff_out="$(diff -rq "$STAGE_DIR/backend/dist" "$TARGET_DIR/backend/dist" 2>&1 || true)"
  if [ -n "$diff_out" ]; then
    ZS_DEPLOY_PATH="restart"
    ZS_DEPLOY_REASON="backend dist differs"
    echo "first differing backend files:"
    printf '%s\n' "$diff_out" | head -n 10
    return 0
  fi
  if [ -z "$prev_sha" ] || ! git -C "$TARGET_DIR" cat-file -e "$prev_sha^{commit}" 2>/dev/null; then
    ZS_DEPLOY_PATH="restart"
    ZS_DEPLOY_REASON="previous sha unknown to git"
    return 0
  fi
  git_out="$(git -C "$TARGET_DIR" diff --name-only "$prev_sha" "$DEPLOY_SHA" -- releases/ backend/package.json backend/package-lock.json 2>/dev/null || echo __git_error__)"
  if [ -n "$git_out" ]; then
    ZS_DEPLOY_PATH="restart"
    ZS_DEPLOY_REASON="releases/ or backend package files changed"
    echo "first differing tracked files:"
    printf '%s\n' "$git_out" | head -n 10
    return 0
  fi
  env_now="$(zs_env_fingerprint "$TARGET_DIR/backend/.env")"
  env_state="$(zs_state_get env_sha256)"
  if [ -z "$env_state" ] || [ "$env_now" != "$env_state" ]; then
    ZS_DEPLOY_PATH="restart"
    ZS_DEPLOY_REASON="backend/.env changed since last backend boot"
    return 0
  fi
  ZS_DEPLOY_PATH="frontend-only"
  ZS_DEPLOY_REASON="backend dist identical, no pending migrations, env unchanged"
}
zs_run_frontend_only() {
  # Swap frontend/dist only. No write-block, no pm2, backend
  # and its dist.prev untouched. Failure swaps the frontend
  # back (here, or via the exit trap on TERM/SSH drop).
  zs_retain_assets "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist" || return 1
  zs_restore_apk "$STAGE_DIR/frontend/dist"
  zs_swap_in "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist" || return 1
  FRONTEND_ONLY_SWAPPED=1
  if [ ! -f "$TARGET_DIR/frontend/dist/index.html" ] || ! check_health; then
    echo "::error::frontend-only verification failed - swapping the previous frontend back" >&2
    if zs_swap_back "$TARGET_DIR/frontend/dist"; then
      FRONTEND_ONLY_SWAPPED=0
      ZS_FRONTEND_SWAP_STATE=0
      zs_state_write "frontend_prev_valid=false" "rolled_back=true" || true
    fi
    return 1
  fi
  DEPLOY_HEALTH_OK=1
  local old_current
  old_current="$(zs_state_get current_sha)"
  zs_state_write \
    "current_sha=$DEPLOY_SHA" \
    "previous_sha=$old_current" \
    "last_path=frontend-only" \
    "frontend_prev_valid=true" \
    "rolled_back=false" || return 1
  rm -rf "$STAGE_DIR" "$RELEASE_TGZ"
  echo "Deployed $DEPLOY_SHA successfully (frontend-only)"
  return 0
}
zs_preflight_new_build() {
  # Preflight the staged build on loopback beside the live
  # build. Both gates inline only, never exported: schedulers
  # off, boot writers off. Failure = exit with no change.
  clear_stale_preflight_port || return 1
  if [ ! -d "$TARGET_DIR/backend/node_modules" ]; then
    echo "::error::production node_modules missing - refusing to preflight" >&2
    return 1
  fi
  if [ -e "$STAGE_DIR/backend/node_modules" ] || [ -L "$STAGE_DIR/backend/node_modules" ]; then
    echo "::error::staged backend already contains node_modules - refusing to preflight" >&2
    return 1
  fi
  ln -s "$TARGET_DIR/backend/node_modules" "$STAGE_DIR/backend/node_modules" || return 1
  local log="/tmp/zsystems-preflight-$DEPLOY_SHA.log"
  (unset MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; exec env HOST=127.0.0.1 PORT="$PREFLIGHT_PORT" APP_PORT="$PREFLIGHT_PORT" ZS_PREFLIGHT=1 DISABLE_SCHEDULERS=true node --env-file="$TARGET_DIR/backend/.env" "$STAGE_DIR/backend/dist/main.js" > "$log" 2>&1) < /dev/null &
  PREFLIGHT_PID=$!
  if ! check_health "$PREFLIGHT_PORT"; then
    echo "::error::new build failed preflight health - no change made, previous build still serving" >&2
    tail -n 50 "$log" || true
    stop_preflight
    return 1
  fi
  stop_preflight
  if [ -n "$PREFLIGHT_PID" ] || ! wait_preflight_port_free; then
    echo "::error::preflight did not stop verified - refusing to continue beside a second writer" >&2
    return 1
  fi
  echo "Preflight healthy on loopback and stopped verified"
  return 0
}
zs_run_restart() {
  # Preflight, then write-block + drain + swap both + reload.
  # The block stays on through the restart: the frontend only
  # retries writes on 503 maintenance, not on 502. Health
  # failure or TERM after the swap rolls back through the
  # exit trap (MAINTENANCE_ACTIVE=1, MIGRATIONS_STARTED=0, so
  # the trap swaps both folders back and never touches the DB).
  zs_preflight_new_build || return 1
    zs_retain_assets "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist" || return 1
  zs_restore_apk "$STAGE_DIR/frontend/dist"
  write_block_on || { echo "::error::could not prove the write-block active - previous build left serving" >&2; return 1; }
  WRITE_BLOCK_ACTIVE=1
  write_block_start_renewer "$$"
  local drain_rc=0
  zs_drain_writers 20 || drain_rc=$?
  if [ "$drain_rc" -ne 0 ]; then
    echo "::error::writer drain did not complete - lifting the block, cancelling the deploy, previous build still serving" >&2
    write_block_off_and_stop_renewer && WRITE_BLOCK_ACTIVE=0 || true
    return 1
  fi
  MAINTENANCE_ACTIVE=1
  zs_swap_in "$TARGET_DIR/backend/dist" "$STAGE_DIR/backend/dist" || return 1
  zs_swap_in "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist" || return 1
  DEPLOY_SWAPPED=1
  if zs_pm2 describe "$BACKEND_PM2_NAME" > /dev/null 2>&1; then
    zs_pm2 reload "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || return 1
  else
    zs_pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name "$BACKEND_PM2_NAME" --cwd "$TARGET_DIR/backend" --node-args="--env-file=$TARGET_DIR/backend/.env" || return 1
  fi
  if ! check_health; then
    echo "::error::new build unhealthy after restart - rolling back to the previous build (database untouched)" >&2
    return 1
  fi
  DEPLOY_HEALTH_OK=1
  write_block_off_and_stop_renewer || return 1
  WRITE_BLOCK_ACTIVE=0
  MAINTENANCE_ACTIVE=0
  zs_record_backend_boot "restart" 0 "$(zs_lockfile_changed_since_backend_sha)" || return 1
  zs_pm2 save || true
  rm -rf "$STAGE_DIR" "$RELEASE_TGZ"
  echo "Deployed $DEPLOY_SHA successfully (restart)"
  return 0
}
zs_deploy_dispatch() {
  # Returns 0 = fast path completed, 2 = continue maintenance,
  # 1 = abort the deploy.
  zs_classify_deploy
  case "$ZS_DEPLOY_PATH" in
    frontend-only)
      zs_run_frontend_only
      ;;
    restart)
      zs_run_restart
      ;;
    *)
      return 2
      ;;
  esac
}
