#!/usr/bin/env bash
# Oracle server-side deploy script, streamed over SSH by
# .github/workflows/deploy-oracle.yml (bash -s < scripts/deploy/oracle-remote.sh)
# from the exact CI-verified checkout. Extracted from the workflow YAML
# 2026-12-21 so the YAML stays far under GitHub's 21,000-char
# compiled-expression cap and this script is bash -n checkable.
# Requires env: DEPLOY_SHA, ZS_APPLY_NGINX, ZS_DEPLOY_FAST_PATH,
# ZS_MIGRATE_FROM_JS (each 0 or 1, validated in the workflow).
# Never prints secrets.
set -euo pipefail
# Stage diagnostics (Deploy #617): every pre-swap step names
# itself, and an ERR trap names the stage, line and command of
# any unguarded set -e death, so a failed log always says WHERE
# it died instead of ending mid-step. BASH_COMMAND is the
# unexpanded command text, so no secret value can leak through
# it. Explicit exit-1 paths keep their own ::error:: messages;
# commands tested in if/|| conditions do not fire ERR.
DEPLOY_STAGE="0-init"
stage() { DEPLOY_STAGE="$1"; echo "=== deploy-stage: $DEPLOY_STAGE ==="; }
trap 'rc=$?; echo "::error::deploy failed at stage=$DEPLOY_STAGE line=$LINENO rc=$rc command=$BASH_COMMAND" >&2' ERR
stage "0-init"
echo "Deploying $DEPLOY_SHA at $(date)"
TARGET_DIR="/var/www/zsystems/app"
[ -d "$TARGET_DIR" ] || TARGET_DIR="/var/www/zsystems"
RELEASE_TGZ="/tmp/zsystems-release-$DEPLOY_SHA.tgz"
STAGE_DIR="/var/www/zsystems/.deploy-stage"
cd "$TARGET_DIR"
# DEPLOY-14: one shared lock for deploy + manual rollback,
# taken before the source reset. Held by a holder process
# watching this pid, never by an fd in this shell, so no
# child (renewer, preflight, pm2 daemon) can inherit it and
# keep it after this deploy ends. The holder exits when this
# process dies, so a killed deploy never wedges the next one.
ZS_LOCK_FILE="${ZS_DEPLOY_LOCK_FILE:-/var/www/zsystems/.deploy.lock}"
ZS_LOCK_READY="$(mktemp "${TMPDIR:-/tmp}/zs-deploy-lock-ready.XXXXXX")" && rm -f "$ZS_LOCK_READY"
flock -n "$ZS_LOCK_FILE" bash -c '
  touch "$1"
  while kill -0 "$2" 2>/dev/null; do sleep 0.2; done
' _ "$ZS_LOCK_READY" "$$" < /dev/null > /dev/null 2>&1 &
ZS_LOCK_HOLDER_PID=$!
ZS_LOCK_WAITED=0
while [ ! -f "$ZS_LOCK_READY" ]; do
  if ! kill -0 "$ZS_LOCK_HOLDER_PID" 2>/dev/null || [ "$ZS_LOCK_WAITED" -gt 50 ]; then
    echo "::error::another deploy or rollback is already running (lock $ZS_LOCK_FILE) - refusing to overlap" >&2
    exit 1
  fi
  ZS_LOCK_WAITED=$((ZS_LOCK_WAITED + 1))
  sleep 0.1
done
rm -f "$ZS_LOCK_READY"
# --- Prompt 3 [F8]: maintenance window + data-loss prevention ---
# The app is stopped BEFORE the pre-migration backup, migrations and
# swap, so no client write can land between the backup and a
# possible restore (previously the app kept serving and a restore
# silently lost everything written after the backup). Any failure
# exit while maintenance is active swaps the old build back (only
# if this run swapped), restores the DB to the pre-deploy schema
# (only if migrations started and were not already handled), and
# restarts the previous build. The live database is never dropped:
# a restore renames it to a preserved snapshot first.
BACKEND_PM2_NAME="zsystems-backend"
MAINTENANCE_ACTIVE=0
WRITE_BLOCK_ACTIVE=0
DEPLOY_SWAPPED=0
DEPLOY_HEALTH_OK=0
# Set once rollback_to_previous has restarted the previous build
# and re-checked it: the exit trap must not stop that build again
# and reload it a second time, unverified (Deploy 691).
DEPLOY_ROLLBACK_DONE=0
MIGRATIONS_STARTED=0
DB_HANDLED=0
FRONTEND_ONLY_SWAPPED=0
ZS_BACKEND_SWAP_STATE=0
ZS_FRONTEND_SWAP_STATE=0
ZS_LOCKFILE_CHANGED=0
PREFLIGHT_PID=""
PREFLIGHT_PORT=3100
# Public-port health probes, explicit: the final gate and the
# rollback re-check must prove readiness (DB reachable), not just
# liveness, on port 3000. check_health reuses the same paths on the
# loopback preflight port before external traffic opens.
HEALTH_LIVE_URL="http://127.0.0.1:3000/api/health/live"
HEALTH_READY_URL="http://127.0.0.1:3000/api/health/ready"
# Liquidation F8: stopping the writer is verified, never assumed.
# An unverified pm2 stop used to let backup/migrations/DB-revert run
# while the old (or new) build might still be accepting writes.
# Returns 0 only when pm2 reports no live pid for the backend (or
# the backend is not pm2-managed at all); 1 when the stop failed or
# a pid is still alive after the grace window.
stop_backend_verified() {
  if ! pm2 describe "$BACKEND_PM2_NAME" > /dev/null 2>&1; then
    return 0
  fi
  if ! pm2 stop "$BACKEND_PM2_NAME"; then
    echo "::error::pm2 stop $BACKEND_PM2_NAME failed - refusing to continue while a writer may be active" >&2
    return 1
  fi
  local pid attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    pid=$(pm2 pid "$BACKEND_PM2_NAME" 2>/dev/null || true)
    if [ -z "$pid" ] || [ "$pid" = "0" ]; then
      return 0
    fi
    sleep 1
  done
  echo "::error::backend pid $pid still alive after pm2 stop - refusing to continue while a writer is active" >&2
  return 1
}
# Deploy 696: a leftover preflight from an earlier deploy still
# held the loopback port, so the deploy migrated, refused at the
# preflight gate, and rolled the migration back. The listener is
# now identified before any refusal: a verified stale preflight
# (node running this app's staged/live dist/main build) is
# terminated and the port proven free; anything else on the port
# is unknown and still refuses fail-closed - a foreign process on
# this multi-project server is never killed on a guess. Only pids
# are logged, never a foreign cmdline (it may carry secrets).
preflight_pid_alive() {
  local pid="$1" state=""
  kill -0 "$pid" 2>/dev/null || return 1
  # A zombie is dead: kill -0 still succeeds until its parent reaps
  # it, and polling that would burn the whole grace window.
  if [ -r "/proc/$pid/status" ]; then
    state=$(awk '/^State:/ { print $2; exit }' "/proc/$pid/status" 2>/dev/null || true)
    if [ "$state" = "Z" ]; then return 1; fi
  fi
  return 0
}
preflight_listener_pids() {
  local pids=""
  if command -v ss > /dev/null 2>&1; then
    pids=$(ss -ltnp "sport = :$PREFLIGHT_PORT" 2>/dev/null | grep -o 'pid=[0-9][0-9]*' | cut -d= -f2 | sort -u || true)
    # fuser is only a fallback for a listener ss can see but
    # whose pid it cannot: on a free port fuser could name a mere
    # client socket, which must never be mistaken for a listener.
    if [ -n "$pids" ] || ! preflight_port_listening; then
      if [ -n "$pids" ]; then printf '%s\n' "$pids"; fi
      return 0
    fi
  fi
  if command -v fuser > /dev/null 2>&1; then
    pids=$(fuser -n tcp "$PREFLIGHT_PORT" 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' | sort -u || true)
  fi
  if [ -n "$pids" ]; then printf '%s\n' "$pids"; fi
  return 0
}
preflight_port_listening() {
  # True when a socket listens on the port, even if its pid is not
  # visible to this user (ss without pid=): that listener is
  # unknown and must refuse, never be assumed free.
  if command -v ss > /dev/null 2>&1; then
    ss -ltn "sport = :$PREFLIGHT_PORT" 2>/dev/null | grep -q 'LISTEN'
    return $?
  fi
  [ -n "$(preflight_listener_pids)" ]
}
preflight_port_answers() {
  curl -s -o /dev/null --max-time 3 "http://127.0.0.1:$PREFLIGHT_PORT/api/health/live"
}
preflight_port_free() {
  ! preflight_port_listening && [ -z "$(preflight_listener_pids)" ] && ! preflight_port_answers
}
wait_preflight_port_free() {
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if preflight_port_free; then return 0; fi
    sleep 1
  done
  preflight_port_free
}
is_stale_preflight_pid() {
  local pid="$1" cmdline="" cwd="" exe=""
  if [ "$pid" = "$$" ]; then return 1; fi
  if [ ! -r "/proc/$pid/cmdline" ]; then return 1; fi
  cmdline=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
  if [ -z "$cmdline" ]; then return 1; fi
  exe=$(readlink "/proc/$pid/exe" 2>/dev/null || true)
  exe=${exe% (deleted)}
  if [ -n "$exe" ]; then
    if [ "${exe##*/}" != "node" ]; then return 1; fi
  else
    # exe unreadable (permissions): fall back to argv[0].
    case "$cmdline" in
      node\ *|*/node\ *) ;;
      *) return 1 ;;
    esac
  fi
  # Our preflight launches the staged build by absolute path (an
  # earlier deploy's stage dir is this same fixed path).
  case "$cmdline" in
    *"$STAGE_DIR/backend/dist/main.js"*|*"$STAGE_DIR/backend/dist/main "*|\
    *"$TARGET_DIR/backend/dist/main.js"*|*"$TARGET_DIR/backend/dist/main "*)
      return 0
      ;;
  esac
  # A relative dist/main counts only when its working directory
  # is this app's backend/stage, so another project's node app
  # holding the same port stays unknown and is never killed.
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
  cwd=${cwd% (deleted)}
  case "$cmdline" in
    *" dist/main.js "*|*" dist/main "*|*" ./dist/main.js "*|*" ./dist/main "*)
      case "$cwd" in
        "$TARGET_DIR/backend"|"$STAGE_DIR/backend") return 0 ;;
      esac
      ;;
  esac
  return 1
}
kill_preflight_pid_verified() {
  # $1 pid; $2 = 1 re-verifies identity before each signal (a
  # stale pid is not our child: it can die and be reused between
  # identification and kill, and the reused pid must never be
  # signalled). Our own preflight child cannot be reused while
  # unreaped, so stop_preflight passes 0. TERM first, KILL only
  # after the grace window; returns 0 only once the pid is dead
  # (or its identity changed, meaning the stale process is gone -
  # the caller's port-free proof then decides).
  local pid="$1" verify="${2:-1}" attempt
  if ! preflight_pid_alive "$pid"; then return 0; fi
  if [ "$verify" = "1" ] && ! is_stale_preflight_pid "$pid"; then return 0; fi
  kill -TERM "$pid" 2>/dev/null || true
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if ! preflight_pid_alive "$pid"; then return 0; fi
    sleep 1
  done
  if [ "$verify" = "1" ] && ! is_stale_preflight_pid "$pid"; then return 0; fi
  kill -KILL "$pid" 2>/dev/null || true
  for attempt in 1 2 3 4 5; do
    if ! preflight_pid_alive "$pid"; then return 0; fi
    sleep 1
  done
  ! preflight_pid_alive "$pid"
}
clear_stale_preflight_port() {
  # Returns 0 only when the preflight port is proven free: no
  # listener at all, or every listener was a verified stale
  # preflight that is now dead with the port free. An unknown or
  # unidentifiable listener returns 1 and is never signalled.
  local pids pid
  pids=$(preflight_listener_pids)
  if [ -z "$pids" ]; then
    if preflight_port_listening || preflight_port_answers; then
      echo "::error::preflight port $PREFLIGHT_PORT already answers but its listener pid cannot be identified - refusing to preflight against an unknown process" >&2
      return 1
    fi
    return 0
  fi
  # Verify every listener before signalling any of them, so an
  # unknown co-listener refuses with nothing killed.
  for pid in $pids; do
    # A listener pid that just died is a closing socket, not an
    # unknown process; the port-free proof below decides.
    if preflight_pid_alive "$pid" && ! is_stale_preflight_pid "$pid"; then
      echo "::error::preflight port $PREFLIGHT_PORT is held by unknown process pid $pid (not a stale zs preflight) - refusing to kill it or preflight against it" >&2
      return 1
    fi
  done
  for pid in $pids; do
    echo "Stale preflight process pid $pid from an earlier deploy still holds port $PREFLIGHT_PORT - terminating it verified"
    if ! kill_preflight_pid_verified "$pid" 1; then
      echo "::error::stale preflight pid $pid did not die after TERM/KILL - refusing to continue" >&2
      return 1
    fi
  done
  if ! wait_preflight_port_free; then
    echo "::error::preflight port $PREFLIGHT_PORT still occupied after terminating the stale preflight - refusing to continue" >&2
    return 1
  fi
  echo "Preflight port $PREFLIGHT_PORT is free"
  return 0
}
# The preflight instance (new build on a loopback-only port, before
# external traffic opens) must never outlive this script.
stop_preflight() {
  # Always kills and waits (TERM, grace, KILL, reap), and always
  # returns 0: it runs inside the EXIT trap and rollback, where a
  # non-zero return under set -e could abort the rollback itself.
  # Callers that must not proceed under a live preflight check
  # PREFLIGHT_PID / the port explicitly after calling this; the
  # pid stays set when the kill could not be verified, so the
  # next stop_preflight (trap/rollback retry) tries again.
  if [ -n "$PREFLIGHT_PID" ]; then
    local pid="$PREFLIGHT_PID"
    if kill_preflight_pid_verified "$pid" 0; then
      wait "$pid" 2>/dev/null || true
      PREFLIGHT_PID=""
    else
      echo "::error::preflight pid $pid did not die after TERM/KILL - it may still be writing" >&2
    fi
  fi
  # Drop the preflight dependency symlink (see stage 5b) as soon
  # as the preflight is dead, so no later rm -rf of the stage dir
  # can ever be mistaken for deleting the live node_modules it
  # points at. Only a symlink is removed, never a real directory.
  if [ -L "$STAGE_DIR/backend/node_modules" ]; then
    rm -f "$STAGE_DIR/backend/node_modules"
  fi
  return 0
}
check_health() {
  local port="${1:-3000}" live_url ready_url
  if [ "$port" = "3000" ]; then
    live_url="$HEALTH_LIVE_URL"
    ready_url="$HEALTH_READY_URL"
  else
    live_url="http://127.0.0.1:$port/api/health/live"
    ready_url="http://127.0.0.1:$port/api/health/ready"
  fi
  for i in $(seq 1 120); do
    sleep 0.5
    LIVE=$(curl -s -o /dev/null -w "%{http_code}" "$live_url" --max-time 2 || true)
    READY=$(curl -s -o /dev/null -w "%{http_code}" "$ready_url" --max-time 2 || true)
    if [ $((i % 10)) -eq 0 ] || { [ "$LIVE" = "200" ] && [ "$READY" = "200" ]; }; then
      echo "Probe #$i (port $port) -> live: $LIVE, ready: $READY"
    fi
    if [ "$LIVE" = "200" ] && [ "$READY" = "200" ]; then return 0; fi
  done
  return 1
}
maintenance_restart_previous() {
  if pm2 describe "$BACKEND_PM2_NAME" > /dev/null 2>&1; then
    (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 reload "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || pm2 restart "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || true)
  elif [ -f "$TARGET_DIR/backend/.env" ]; then
    (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name "$BACKEND_PM2_NAME" --cwd "$TARGET_DIR/backend" --node-args="--env-file=$TARGET_DIR/backend/.env" || true)
  else
    (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name "$BACKEND_PM2_NAME" --cwd "$TARGET_DIR/backend" || true)
  fi
}
# INV-P5-WRITE-BLOCK-TTL-OFFLINE-QUEUE: every lift goes through
# this wrapper so the TTL renewer is stopped BEFORE the flag comes
# down - a renewer racing the lift could otherwise re-install the
# block after it was proven open. The helper is sourced after the
# source update, so every use is type-guarded.
write_block_off_and_stop_renewer() {
  if type write_block_stop_renewer > /dev/null 2>&1; then write_block_stop_renewer; fi
  write_block_off
}
deploy_exit_trap() {
  local rc=$?
  stop_preflight
  # The flag on disk is the truth, not the variable: a kill
  # between write_block_on succeeding and WRITE_BLOCK_ACTIVE=1
  # must still lift (or TTL-expire) the installed flag.
  local block_on=0
  if [ "$WRITE_BLOCK_ACTIVE" = "1" ]; then
    block_on=1
  elif type write_block_is_on > /dev/null 2>&1 && write_block_is_on; then
    block_on=1
  fi
  if [ "$rc" -ne 0 ] && [ "$MAINTENANCE_ACTIVE" != "1" ] && { [ "${FRONTEND_ONLY_SWAPPED:-0}" = "1" ] || [ "${ZS_FRONTEND_SWAP_STATE:-0}" != "0" ]; } && [ "$DEPLOY_HEALTH_OK" != "1" ]; then
    # Frontend-only failure (incl. TERM/SSH drop between swap
    # and verification): swap the frontend back only. The
    # backend, its dist.prev and the database are untouched.
    echo "::error::frontend-only deploy failed (stage=$DEPLOY_STAGE rc=$rc) - swapping the previous frontend back" >&2
    if type zs_restore_swap_state > /dev/null 2>&1; then zs_restore_swap_state "$TARGET_DIR/frontend/dist" "${ZS_FRONTEND_SWAP_STATE:-2}"; elif [ -d "$TARGET_DIR/frontend/dist.prev" ]; then rm -rf "$TARGET_DIR/frontend/dist"; mv "$TARGET_DIR/frontend/dist.prev" "$TARGET_DIR/frontend/dist"; fi
    FRONTEND_ONLY_SWAPPED=0
    ZS_FRONTEND_SWAP_STATE=0
    if type zs_state_write > /dev/null 2>&1; then zs_state_write "frontend_prev_valid=false" "rolled_back=true" || true; fi
  elif [ "$rc" -ne 0 ] && [ "$MAINTENANCE_ACTIVE" = "1" ] && [ "$DEPLOY_HEALTH_OK" != "1" ] && [ "$DEPLOY_ROLLBACK_DONE" != "1" ]; then
    echo "::error::deploy failed during maintenance (stage=$DEPLOY_STAGE rc=$rc) - restoring previous build and restarting it" >&2
    # F8: no folder swap and no DB revert while a writer is active.
    stop_backend_verified || echo "::error::could not verify the backend stopped during trap rollback - DB revert will refuse if a writer is still active" >&2
    if [ "${ZS_BACKEND_SWAP_STATE:-0}" != "0" ] || [ "${ZS_FRONTEND_SWAP_STATE:-0}" != "0" ]; then
      # Restore only the directories THIS deploy swapped (state
      # recorded per mv); a stale .prev from a previous deploy
      # (state 0) is never restored over the live build.
      if type zs_restore_swap_state > /dev/null 2>&1; then
        zs_restore_swap_state "$TARGET_DIR/backend/dist" "${ZS_BACKEND_SWAP_STATE:-0}"
        zs_restore_swap_state "$TARGET_DIR/frontend/dist" "${ZS_FRONTEND_SWAP_STATE:-0}"
      fi
      ZS_BACKEND_SWAP_STATE=0
      ZS_FRONTEND_SWAP_STATE=0
      if type zs_state_write > /dev/null 2>&1; then zs_state_write "frontend_prev_valid=false" "backend_prev_valid=false" "rolled_back=true" || true; fi
    fi
    if [ "$MIGRATIONS_STARTED" = "1" ] && [ "$DB_HANDLED" != "1" ] && type restore_db_to_pre_deploy > /dev/null 2>&1; then
      restore_db_to_pre_deploy || echo "::error::database could not be brought back to the pre-deploy schema - manual recovery needed (docs/DISASTER_RECOVERY.md); any preserved snapshot was NOT deleted" >&2
    fi
    maintenance_restart_previous
    # F8: the write-block stays on through the restore; it lifts
    # only once the stable previous build proves healthy. An
    # unhealthy previous build keeps writes blocked - but only
    # until the flag TTL expires (max 10min, checked by nginx on
    # every request), never indefinitely: the renewer is stopped
    # below, so nothing extends that expiry after this trap.
    if [ "$block_on" = "1" ] && type check_health > /dev/null 2>&1; then
      if check_health; then
        if write_block_off_and_stop_renewer; then WRITE_BLOCK_ACTIVE=0; block_on=0; else echo "::error::write-block could not be lifted after rollback health success - its TTL expiry still auto-lifts it within 10min" >&2; fi
      else
        echo "::error::previous build unhealthy after trap rollback - write-block stays ON until its TTL expiry (max 10min) auto-lifts it" >&2
      fi
    fi
  elif [ "$block_on" = "1" ] && type write_block_off > /dev/null 2>&1; then
    # Abnormal (or unexpectedly flag-carrying) exit OUTSIDE the
    # maintenance rollback above: a pre-maintenance abort, a
    # failure after final health already proved the new build, a
    # rollback that already ran, or a clean exit that somehow left
    # the flag installed. Verify the stable version state first,
    # then guarantee the flag comes down - the previous code left
    # it installed forever on exactly these paths. The one
    # exception is a completed rollback whose stable build proved
    # unhealthy: there the flag stays only until its TTL expiry.
    if [ "$rc" -ne 0 ] && [ "$DEPLOY_ROLLBACK_DONE" = "1" ] && [ "$DEPLOY_HEALTH_OK" != "1" ]; then
      echo "::error::deploy failed after rollback with the stable build unhealthy - write-block stays ON until its TTL expiry (max 10min) auto-lifts it" >&2
    elif check_health; then
      if write_block_off_and_stop_renewer; then WRITE_BLOCK_ACTIVE=0; block_on=0; else echo "::error::write-block could not be lifted on exit after stable health success - its TTL expiry still auto-lifts it within 10min" >&2; fi
    elif [ "$MAINTENANCE_ACTIVE" != "1" ]; then
      # No maintenance window ever opened (or it already closed
      # healthy): this deploy changed nothing the flag protects,
      # so lifting restores exactly the pre-deploy state even
      # when the health probe cannot answer right now.
      echo "::warning::stable health probe did not answer on exit, but no maintenance window is open - lifting the write-block to the pre-deploy state" >&2
      if write_block_off_and_stop_renewer; then WRITE_BLOCK_ACTIVE=0; block_on=0; else echo "::error::write-block could not be lifted on exit - its TTL expiry still auto-lifts it within 10min" >&2; fi
    else
      echo "::error::stable build unhealthy on exit during maintenance - write-block stays ON until its TTL expiry (max 10min) auto-lifts it" >&2
    fi
  fi
  # Whatever path was taken, renewal ends with this process: any
  # flag still installed now counts down to its TTL expiry and
  # nginx ignores it from that second on (SIGKILL/reboot safe -
  # the renewer also dies with this pid on its own).
  if type write_block_stop_renewer > /dev/null 2>&1; then write_block_stop_renewer; fi
  if [ -n "${ZS_LOCK_HOLDER_PID:-}" ]; then kill "$ZS_LOCK_HOLDER_PID" 2>/dev/null || true; fi
  exit "$rc"
}
# EXIT runs the rollback/lift above; INT/TERM/HUP are funnelled
# into it with their conventional codes, and ERR (set at the top
# of this script, naming stage/line/command) reaches it through
# set -e. SIGKILL cannot be trapped - that is what the flag TTL
# in write-block.sh covers.
trap deploy_exit_trap EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
stage "1-source-update"
echo "=== 1. Source update (needed for migrations) ==="
git config --global --add safe.directory "$TARGET_DIR" 2>/dev/null || true
git fetch origin main < /dev/null
git reset --hard "$DEPLOY_SHA"
# INV-CLOSURE-BATCH2-F8-WRITE-BLOCK: nginx write-block drain
# toggle (503 + Retry-After for writes, health/readiness exempt).
# Sourced after the source update so this deploy's version runs.
ZS_WRITE_BLOCK_SOURCE="$TARGET_DIR/deploy/nginx/write-block.conf"
# Probe every 1s x32: same ~32s budget as the old 2s x16.
export ZS_WRITE_BLOCK_PROBE_ATTEMPTS=32
export ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS=1
# shellcheck disable=SC1091
. "$TARGET_DIR/scripts/deploy/write-block.sh"
# DEPLOY-14 helpers, sourced after the reset so this deploy's
# versions run (they cannot be sourced before stage 1: on the
# first deploy carrying them they do not exist on the server
# until the reset lands).
# shellcheck disable=SC1091
. "$TARGET_DIR/scripts/deploy/deploy-common.sh"
# shellcheck disable=SC1091
. "$TARGET_DIR/scripts/deploy/retain-assets.sh"
# shellcheck disable=SC1091
. "$TARGET_DIR/scripts/deploy/fast-path.sh"
stage "2-backend-dependencies"
echo "=== 2. Backend dependencies (only when the lockfile changed) ==="
cd "$TARGET_DIR/backend"
echo "server node=$(node --version 2>/dev/null || echo missing) npm=$(npm --version 2>/dev/null || echo missing)"
if [ ! -f package-lock.json ]; then
  echo "::error::backend/package-lock.json missing after source update; refusing to deploy"
  exit 1
fi
LOCK_HASH=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ ! -d node_modules ] || [ "$(cat node_modules/.zs-lock-hash 2>/dev/null || true)" != "$LOCK_HASH" ]; then
  ZS_LOCKFILE_CHANGED=1
  echo "package-lock.json changed - running npm ci on the server (lock hash $LOCK_HASH)"
  if ! npm ci --no-audit --no-fund < /dev/null; then
    echo "::error::npm ci failed at stage 2 (server node/npm versions above; the previous build keeps serving, but node_modules may be incomplete - do not restart the backend until a deploy succeeds)"
    exit 1
  fi
  echo "$LOCK_HASH" > node_modules/.zs-lock-hash
else
  echo "package-lock.json unchanged - skipping npm ci"
fi
stage "3-unpack-release"
echo "=== 3. Unpack prebuilt release ==="
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
tar -xzf "$RELEASE_TGZ" -C "$STAGE_DIR"
if [ ! -f "$STAGE_DIR/backend/dist/main.js" ] || [ ! -f "$STAGE_DIR/frontend/dist/index.html" ]; then
  echo "::error::release tarball $RELEASE_TGZ is missing backend/dist/main.js or frontend/dist/index.html; refusing to deploy"
  exit 1
fi
# DEPLOY-14: built-JS migrations read the staged dist, and
# classification + fast paths run now, while the previous
# build still serves. Dispatch returns 0 = fast path done,
# 2 = continue into maintenance below, 1 = abort.
export ZS_MIGRATE_DIST="$STAGE_DIR/backend/dist"
stage "3a-classify"
ZS_DISPATCH_RC=0
zs_deploy_dispatch || ZS_DISPATCH_RC=$?
if [ "$ZS_DISPATCH_RC" = "0" ]; then
  exit 0
fi
if [ "$ZS_DISPATCH_RC" != "2" ]; then
  exit 1
fi
# Retain previous-build assets + restore the APK into the
# staged dist BEFORE the write-block: both only read the live
# frontend, so they must not eat seconds inside the downtime.
zs_retain_assets "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist" || { echo "::error::asset retention failed before maintenance - previous build left serving"; exit 1; }
zs_restore_apk "$STAGE_DIR/frontend/dist"
stage "3b-maintenance-window"
echo "=== 3b. Maintenance window: write-block drain, then stop the app before backup/migrations/swap ==="
# F8: writes are blocked at nginx (503 + Retry-After, only
# /health /readiness exempt) BEFORE the backup, migrations and
# swap, and the block is probe-proven. If it cannot be proven the
# deploy aborts here with the previous build still serving.
if ! write_block_on; then
  echo "::error::could not prove the nginx write-block active - aborting before backup/migrations; previous build left serving"
  exit 1
fi
WRITE_BLOCK_ACTIVE=1
# TTL flag renewal for exactly as long as this deploy process
# lives; if the process dies the flag expires within 10min and
# nginx ignores it (writes + login resume, nobody lifts by hand).
write_block_start_renewer "$$"
# DEPLOY-14: drain in-flight writers before stopping the
# backend. Timeout/error aborts with the previous build
# still serving and the block lifted.
if ! zs_drain_before_stop; then
  echo "::error::writer drain did not complete - aborting before backup/migrations; previous build left serving"
  write_block_off_and_stop_renewer && WRITE_BLOCK_ACTIVE=0 || echo "::error::write-block could not be lifted after abort - its TTL expiry still auto-lifts it within 10min" >&2
  exit 1
fi
# F8: the stop is verified (exit code + no live pid) BEFORE the
# backup and migrations. If it cannot be verified the deploy aborts
# here with the previous build still serving — maintenance never
# starts, so the trap must not restart or roll anything back.
if pm2 describe "$BACKEND_PM2_NAME" > /dev/null 2>&1; then
  if ! stop_backend_verified; then
    echo "::error::could not verify the backend stopped - aborting before backup/migrations; previous build left as-is"
    write_block_off_and_stop_renewer && WRITE_BLOCK_ACTIVE=0 || echo "::error::write-block could not be lifted after abort - its TTL expiry still auto-lifts it within 10min" >&2
    exit 1
  fi
  echo "Backend stopped and verified for maintenance; client writes are blocked until the new build passes health or the previous build is restarted"
elif curl -s -o /dev/null --max-time 3 "$HEALTH_LIVE_URL"; then
  echo "::error::a backend answers on port 3000 but is not pm2-managed ($BACKEND_PM2_NAME) - refusing to migrate under an unmanaged writer"
  write_block_off_and_stop_renewer && WRITE_BLOCK_ACTIVE=0 || echo "::error::write-block could not be lifted after abort - its TTL expiry still auto-lifts it within 10min" >&2
  exit 1
else
  echo "Backend not running under PM2 and nothing answers on port 3000; nothing to stop"
fi
MAINTENANCE_ACTIVE=1
# Deploy 696: clear a leftover preflight writer NOW, before the
# backup/migrations it would otherwise keep writing through, and
# learn about an unknown listener before migrating instead of
# after. Failure exits through the trap, which restarts the
# previous build (nothing swapped, no migrations started yet).
if ! clear_stale_preflight_port; then
  echo "::error::preflight port $PREFLIGHT_PORT is not free - aborting before backup/migrations; previous build will be restarted"
  exit 1
fi
stage "4-pre-migration-backup"
echo "=== 4. Encrypted pre-migration backup ==="
if [ ! -s /etc/zsystems/backup-passphrase ]; then
  echo "::error::/etc/zsystems/backup-passphrase is missing or empty; refusing to migrate without an encrypted pre-migration backup"
  exit 1
fi
bash "$TARGET_DIR/deploy/scripts/zsystems-backup.sh" hourly
stage "4b-pre-deploy-state"
echo "=== 4b. Record pre-deploy schema state (for the failure trap) ==="
stage "4b-env-parse"
# Explicit zs env path only - never searched for (multi-project server).
APP_ENV_FILE="$TARGET_DIR/backend/.env"
echo "app env file: $APP_ENV_FILE"
# shellcheck disable=SC1091
. "$TARGET_DIR/scripts/deploy/ensure-db-roles.sh"
stage "4b-migration-list"
PRE_MIGRATIONS_FILE="/tmp/zsystems-pre-deploy-migrations-$DEPLOY_SHA.txt"
# stdout+stderr together (2>&1): empty stdout must never hide the
# cause again (Deploy #617/#619/#620). On any failure the last 40
# lines print with password-bearing lines redacted.
if ! npm run --silent migration:list > "$PRE_MIGRATIONS_FILE" 2>&1; then
  echo "::error::Cannot list migrations - refusing to deploy without a known pre-deploy schema. migration:list output (last 40 lines, redacted): $(annotation_tail "$PRE_MIGRATIONS_FILE")"
  print_redacted_tail40 "$PRE_MIGRATIONS_FILE"
  exit 1
fi
PRE_MIGRATION_COUNT=$(grep -c ': applied$' "$PRE_MIGRATIONS_FILE" 2>/dev/null || true)
if [ "${PRE_MIGRATION_COUNT:-0}" -le 0 ]; then
  echo "::error::Pre-deploy migration list is empty - refusing to deploy without a known pre-deploy schema. migration:list output (last 40 lines, redacted): $(annotation_tail "$PRE_MIGRATIONS_FILE")"
  print_redacted_tail40 "$PRE_MIGRATIONS_FILE"
  exit 1
fi
ZS_PENDING_MIGRATIONS=$(grep -c ': pending$' "$PRE_MIGRATIONS_FILE" 2>/dev/null || true)
echo "Pre-deploy applied migrations: $PRE_MIGRATION_COUNT (pending: ${ZS_PENDING_MIGRATIONS:-0})"
# The step-4 backup is the restore source of last resort. It must be
# the file this deploy just took, not an older one.
# sort must not write into a pipe read by `head -1`: head exits
# after the first line, sort gets SIGPIPE on its next write, and
# under `set -euo pipefail` the deploy dies with 141 (deploy #186).
# sort writes to a file instead; head reads the file.
stage "4b-backup-locate"
HOURLY_BACKUP_LIST=$(mktemp /tmp/zs-hourly-backup-list-XXXXXX)
# find exits non-zero when the backup dir is missing or an
# entry is unreadable; under pipefail + set -e that killed
# the deploy silently right after the migration count
# (stderr was discarded). Guard the pipeline and let the
# explicit empty check below name the failure instead.
find /var/backups/zsystems -maxdepth 1 -type f -name 'zsystems_hourly_*.sql.gz.enc' -printf '%T@ %p\n' 2>/dev/null | sort -nr > "$HOURLY_BACKUP_LIST" || true
HOURLY_BACKUP=$(head -1 "$HOURLY_BACKUP_LIST" | cut -d' ' -f2- || true)
rm -f "$HOURLY_BACKUP_LIST"
if [ -z "$HOURLY_BACKUP" ] || [ ! -r "$HOURLY_BACKUP" ]; then
  echo "::error::No readable hourly backup from step 4 in /var/backups/zsystems - refusing to deploy without a restore source"
  exit 1
fi
echo "Restore source if the schema cannot be reverted: $HOURLY_BACKUP"
# --- Failure trap: bring the database back to the pre-deploy schema ---
# NOTE: the helpers below never spell out the step-6 reload command
# literally (they use $BACKEND_PM2_NAME): the deploy guard pins the
# step-6 reload to its position after the folder swap, and a second
# literal occurrence would move that pin.
applied_migration_count() {
  # Prints the applied count, or nothing when the list cannot be read
  # (callers must treat "no number" as "state unknown", never as 0:
  # 0 would make the revert loop try to undo every migration).
  local list_output count
  list_output=$(npm run --silent migration:list 2>&1) || return 1
  [ -n "$list_output" ] || return 1
  count=$(printf '%s\n' "$list_output" | grep -c ': applied$' 2>/dev/null || true)
  printf '%s\n' "$count"
}
restart_backend() {
  # Same start-or-reload decision as step 6, usable after a rollback
  # that may have stopped the backend (the restore path does).
  # `pm2 reload` on a stopped process fails, so it falls through to
  # `pm2 restart`, which starts a stopped process.
  local env_file="$APP_ENV_FILE"
  if pm2 describe "$BACKEND_PM2_NAME" > /dev/null 2>&1; then
    (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 reload "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || pm2 restart "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || true)
  elif [ -n "$env_file" ]; then
    (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name "$BACKEND_PM2_NAME" --cwd "$TARGET_DIR/backend" --node-args="--env-file=$env_file" || true)
  else
    (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name "$BACKEND_PM2_NAME" --cwd "$TARGET_DIR/backend" || true)
  fi
}
revert_migrations_to_pre_deploy() {
  # Undoes, one `down` per migration, until the applied list is the
  # pre-deploy list again. Returns:
  #   0 — schema is back at the pre-deploy list
  #   1 — schema is verified ahead AND the revert cannot proceed
  #       (a failed `down`, or a migration without a `down`: Kysely's
  #       migrateDown silently skips it and still exits 0, so the
  #       applied count not dropping is the only signal) — the caller
  #       must fall back to the backup restore
  #   2 — the schema state cannot be read at all — the caller must
  #       NOT restore on an unverified state (dropping the database
  #       on a guess loses data); it must alert and stop instead
  local current next attempts=0
  current=$(applied_migration_count) || return 2
  while [ "$current" -gt "$PRE_MIGRATION_COUNT" ] && [ "$attempts" -lt 100 ]; do
    attempts=$((attempts + 1))
    echo "Reverting one migration (applied $current, pre-deploy $PRE_MIGRATION_COUNT, attempt $attempts)..."
    if ! npm run migration:revert; then
      echo "migration:revert failed - falling back to backup restore"
      return 1
    fi
    next=$(applied_migration_count) || return 2
    if [ "$next" -ge "$current" ]; then
      echo "migration:revert did not reduce the applied count ($current -> $next) - the last migration has no down step; falling back to backup restore"
      return 1
    fi
    current="$next"
  done
  if [ "$current" -eq "$PRE_MIGRATION_COUNT" ]; then
    echo "Schema is back at the pre-deploy migration list ($PRE_MIGRATION_COUNT applied)"
    return 0
  fi
  echo "Revert loop stopped with $current applied migrations (pre-deploy $PRE_MIGRATION_COUNT) - falling back to backup restore"
  return 1
}
restore_database_from_hourly_backup() {
  # LAST RESORT ONLY: preserves the live database by renaming it to
  # a snapshot, then restores the step-4 backup into a fresh
  # database. Maintenance stopped the app before that backup, so no
  # client write can be lost by the restore; the preserved snapshot
  # is kept for manual verification either way. This still runs only
  # when the revert loop demonstrably cannot restore the list.
  # zsystems-restore.sh cannot do this: it only restores daily
  # bundles, and its `full` mode refuses a non-empty database. The
  # decrypt + verify + restore steps below are the recipe proven by
  # the weekly restore drill (zsystems-restore-drill.sh §2-§3).
  local work_dir sql_gz restore_log errors restored_count
  [ -n "${HOURLY_BACKUP:-}" ] && [ -r "$HOURLY_BACKUP" ] || { echo "No hourly backup file to restore from"; return 1; }
  work_dir=$(mktemp -d /tmp/zs-deploy-restore-XXXXXX) || return 1
  sql_gz="$work_dir/dump.sql.gz"
  restore_log="$work_dir/restore.log"
  echo "Restoring the database from hourly backup $(basename "$HOURLY_BACKUP") - data written after the backup is lost"
  if ! { openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 -in "$HOURLY_BACKUP" -out "$sql_gz" -pass "file:/etc/zsystems/backup-passphrase" 2>/dev/null && gzip -t "$sql_gz" 2>/dev/null; } \
    && ! { openssl enc -d -aes-256-cbc -pbkdf2 -in "$HOURLY_BACKUP" -out "$sql_gz" -pass "file:/etc/zsystems/backup-passphrase" 2>/dev/null && gzip -t "$sql_gz" 2>/dev/null; }; then
    echo "Failed to decrypt the hourly backup - manual recovery needed (docs/DISASTER_RECOVERY.md)"
    rm -rf "$work_dir"
    return 1
  fi
  if ! gzip -cd "$sql_gz" | tail -n 5 | grep -q "PostgreSQL database dump complete"; then
    echo "Hourly backup is truncated - refusing to restore it; manual recovery needed"
    rm -rf "$work_dir"
    return 1
  fi
  # F8: verified stop before the database is renamed/restored —
  # never revert or restore under an active writer.
  if ! stop_backend_verified; then
    echo "::error::backend writer could not be verified stopped - refusing to restore the database under it; manual recovery needed (docs/DISASTER_RECOVERY.md)"
    rm -rf "$work_dir"
    return 1
  fi
  # Prompt 3 [F8]: NEVER drop a live database that may have received
  # writes. Rename it to a preserved snapshot (kept until a human
  # deletes it after verifying recovery), then create a fresh
  # database for the backup restore.
  local preserved_db="zsystems_db_preserved_$(date +%Y%m%d%H%M%S)_$(printf '%s' "$DEPLOY_SHA" | cut -c1-8)"
  sudo docker exec zsystems-postgres psql -U postgres -d postgres -q -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'zsystems_db' AND pid <> pg_backend_pid()" > /dev/null 2>&1 || true
  if ! sudo docker exec zsystems-postgres psql -U postgres -d postgres -q -c "ALTER DATABASE zsystems_db RENAME TO $preserved_db"; then
    echo "::error::Failed to preserve the live database as $preserved_db - refusing to restore over it; manual recovery needed (docs/DISASTER_RECOVERY.md)"
    restart_backend; rm -rf "$work_dir"; return 1
  fi
  echo "Live database preserved as snapshot $preserved_db (never auto-deleted; verify recovery, then drop it manually)"
  if ! sudo docker exec zsystems-postgres psql -U postgres -d postgres -q -c "CREATE DATABASE zsystems_db"; then
    echo "::error::Failed to recreate the live database; preserved snapshot $preserved_db holds the pre-restore data - manual recovery needed"
    restart_backend; rm -rf "$work_dir"; return 1
  fi
  gzip -cd "$sql_gz" | sudo docker exec -i zsystems-postgres psql -U postgres -d zsystems_db -q > "$restore_log" 2>&1 || true
  errors=$(grep -c "^ERROR" "$restore_log" 2>/dev/null || true)
  if [ "${errors:-0}" -gt 0 ]; then
    echo "Restore finished with $errors ERROR lines - first: $(grep -m1 -A1 '^ERROR' "$restore_log" | tr '\n' ' ' | cut -c1-300)"
    restart_backend
    rm -rf "$work_dir"
    return 1
  fi
  restored_count=$(applied_migration_count) || { echo "Restored the backup but cannot verify the migration list - manual check needed"; restart_backend; rm -rf "$work_dir"; return 1; }
  rm -rf "$work_dir"
  if [ "$restored_count" -ne "$PRE_MIGRATION_COUNT" ]; then
    echo "Restored backup has $restored_count applied migrations, expected pre-deploy $PRE_MIGRATION_COUNT - manual check needed"
    restart_backend
    return 1
  fi
  echo "Database restored from the hourly backup ($PRE_MIGRATION_COUNT applied migrations)"
  restart_backend
  return 0
}
restore_db_to_pre_deploy() {
  # One decision for both failure modes (failed migrate, failed
  # health check): revert first, restore only when revert cannot.
  # Returns 0 when the schema is back at the pre-deploy list.
  # F8: the writer is stopped and verified first — a migration
  # revert or backup restore NEVER runs while a backend process may
  # still write. Callers restart the previous build afterwards.
  if ! stop_backend_verified; then
    echo "::error::backend writer could not be verified stopped - NOT reverting the database under an active writer; manual recovery needed (docs/DISASTER_RECOVERY.md)" >&2
    return 1
  fi
  stop_preflight
  if [ -n "$PREFLIGHT_PID" ]; then
    echo "::error::preflight writer could not be verified stopped - NOT reverting the database under an active writer; manual recovery needed (docs/DISASTER_RECOVERY.md)" >&2
    return 1
  fi
  local rc=0
  revert_migrations_to_pre_deploy || rc=$?
  if [ "$rc" -eq 0 ]; then return 0; fi
  if [ "$rc" -eq 2 ]; then
    echo "WARNING: cannot read the migration list - NOT restoring on an unverified state; manual recovery needed"
    return 2
  fi
  restore_database_from_hourly_backup
}
stage "5-migrations"
echo "=== 5. Database migrations (before the new code goes live) ==="
MIGRATIONS_STARTED=1
if ! npm run migration:run; then
  echo "Migration failed - restoring the database to the pre-deploy schema"
  DB_HANDLED=1
  if ! restore_db_to_pre_deploy; then
    echo "WARNING: the database could not be brought back to the pre-deploy schema - manual recovery needed (docs/DISASTER_RECOVERY.md)"
  fi
  exit 1
fi
swap_in() {
  local live="$1" fresh="$2" var
  var="$(zs_swap_state_var "$live")"
  printf -v "$var" '1'
  rm -rf "$live.prev"
  if [ -d "$live" ]; then mv "$live" "$live.prev"; fi
  mv "$fresh" "$live"
  printf -v "$var" '2'
}
swap_back() {
  # Per-directory: restores only what THIS deploy swapped
  # (state recorded per mv); a stale .prev (state 0) is left.
  local live="$1" var
  var="$(zs_swap_state_var "$live")"
  zs_restore_swap_state "$live" "${!var:-0}"
  printf -v "$var" '0'
}
# One rollback for both health gates (preflight and final): stop
# every writer and verify it, swap the folders back (only if this
# run swapped), bring the database back to the pre-deploy list
# (restore_db_to_pre_deploy re-verifies the stop itself), restart
# the previous build and re-check its health. Folder-only rollback
# is not enough: the migrations already ran, so the old build would
# run against the new schema.
rollback_to_previous() {
  stop_preflight
  stop_backend_verified || echo "::error::could not verify the backend stopped during rollback - DB revert will refuse if a writer is still active" >&2
  if [ "${ZS_BACKEND_SWAP_STATE:-0}" != "0" ] || [ "${ZS_FRONTEND_SWAP_STATE:-0}" != "0" ]; then
    swap_back "$TARGET_DIR/backend/dist"
    swap_back "$TARGET_DIR/frontend/dist"
  fi
  DB_HANDLED=1
  if ! restore_db_to_pre_deploy; then
    echo "::error::the database could not be brought back to the pre-deploy schema - the old build is running against the new schema; manual recovery needed (docs/DISASTER_RECOVERY.md); any preserved snapshot was NOT deleted"
  fi
  restart_backend
  # F8: the write-block stayed on through the whole restore; lift
  # it only now that the stable previous build is healthy. An
  # unhealthy previous build keeps writes blocked.
  if check_health; then
    if [ "$WRITE_BLOCK_ACTIVE" = "1" ]; then
      if write_block_off_and_stop_renewer; then WRITE_BLOCK_ACTIVE=0; else echo "::error::write-block could not be lifted after rollback health success - its TTL expiry still auto-lifts it within 10min" >&2; fi
    fi
  else
    echo "WARNING: previous build is not healthy either - write-block stays ON until its TTL expiry (max 10min) auto-lifts it"
  fi
  # The previous build is restarted and re-checked; the caller's
  # exit 1 must not make the exit trap stop it and reload it a
  # second time with no health re-check after that reload. The
  # final state of a failed deploy is the previous build RUNNING.
  DEPLOY_ROLLBACK_DONE=1
}
stage "5b-preflight-health"
echo "=== 5b. Preflight: new build health on loopback port $PREFLIGHT_PORT before external traffic opens ==="
# F8: the new version must not receive external write traffic during
# its health window. It first proves itself locally, bound to
# 127.0.0.1 on a non-public port, from the staged build — nginx
# still proxies the public port to the stopped maintenance backend.
# Only a healthy preflight earns the swap + pm2 reload that opens
# traffic. The old build is already stopped, so the preflight is
# the only writer and it is killed before the reload.
# Deploy 696: a verified stale preflight holding the port is
# terminated and the port proven free instead of refusing after
# the migrations already ran; an unknown listener still refuses.
if ! clear_stale_preflight_port; then
  echo "::error::preflight port $PREFLIGHT_PORT already answers - refusing to preflight against an unknown process"
  rollback_to_previous
  exit 1
fi
# Deploy 691: the release tarball carries only backend/dist and
# frontend/dist, so the staged build has no node_modules beside it
# and crashed on its first require (Cannot find module
# '@sentry/node'); production deps resolve only once dist is
# swapped into the live backend folder. Give the staged build the
# exact live layout before launching it: symlink the production
# node_modules (already brought to the new lockfile at stage 2,
# and the same folder the swapped build will run against) in as
# the sibling of the staged dist. The link sits outside dist, so
# swap_in never moves it, and stop_preflight removes the link
# itself once the preflight is dead. Fail closed if the deps or
# a clean stage slot are missing - never preflight dep-less.
if [ ! -d "$TARGET_DIR/backend/node_modules" ]; then
  echo "::error::production node_modules missing at $TARGET_DIR/backend/node_modules - refusing to preflight the staged build without its dependencies"
  rollback_to_previous
  exit 1
fi
if [ -e "$STAGE_DIR/backend/node_modules" ] || [ -L "$STAGE_DIR/backend/node_modules" ]; then
  echo "::error::staged backend already contains node_modules - refusing to preflight against an unknown dependency tree"
  rollback_to_previous
  exit 1
fi
ln -s "$TARGET_DIR/backend/node_modules" "$STAGE_DIR/backend/node_modules"
if [ ! -d "$STAGE_DIR/backend/node_modules" ]; then
  echo "::error::staged node_modules symlink does not resolve to the production dependencies - refusing to preflight"
  rollback_to_previous
  exit 1
fi
PREFLIGHT_LOG="/tmp/zsystems-preflight-$DEPLOY_SHA.log"
# Deploy 696: exec replaces the subshell, so PREFLIGHT_PID is the
# node process itself - killing a wrapper subshell can orphan the
# node listener, which is how a preflight outlived its deploy.
(unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; exec env HOST=127.0.0.1 PORT="$PREFLIGHT_PORT" APP_PORT="$PREFLIGHT_PORT" ZS_PREFLIGHT=1 DISABLE_SCHEDULERS=true node --env-file="$APP_ENV_FILE" "$STAGE_DIR/backend/dist/main.js" > "$PREFLIGHT_LOG" 2>&1) &
PREFLIGHT_PID=$!
if ! check_health "$PREFLIGHT_PORT"; then
  echo "New build failed its local preflight health check - external traffic was never opened; rolling back"
  tail -n 50 "$PREFLIGHT_LOG" || true
  rollback_to_previous
  exit 1
fi
stop_preflight
if [ -n "$PREFLIGHT_PID" ] || ! wait_preflight_port_free; then
  echo "::error::preflight did not stop verified - refusing to open external traffic beside a second writer; rolling back"
  rollback_to_previous
  exit 1
fi
echo "Preflight healthy on loopback; opening external traffic via swap + reload"
stage "6-swap"
echo "=== 6. Swap in the new build ==="
# INV-VAN-APK-DOWNLOAD-BANNER: the van rep APK lives in a
# persistent downloads dir outside the swapped dist (published by
# build-van-rep-apk.yml); restore it into the fresh frontend dist
# so the stable /downloads/zsystems-van-rep.apk URL survives
# every deploy. Missing file = no APK published yet, deploy
# proceeds (banner link 404s until the first APK publish).
if [ -f /var/www/zsystems/downloads/zsystems-van-rep.apk ]; then
  mkdir -p "$STAGE_DIR/frontend/dist/downloads"
  cp /var/www/zsystems/downloads/zsystems-van-rep.apk "$STAGE_DIR/frontend/dist/downloads/zsystems-van-rep.apk"
  if [ -f /var/www/zsystems/downloads/zsystems-van-rep.meta.json ]; then
    cp /var/www/zsystems/downloads/zsystems-van-rep.meta.json "$STAGE_DIR/frontend/dist/downloads/zsystems-van-rep.meta.json"
  fi
  echo "Van rep APK restored into fresh dist downloads"
fi
swap_in "$TARGET_DIR/backend/dist" "$STAGE_DIR/backend/dist"
swap_in "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist"
DEPLOY_SWAPPED=1
stage "6-reload-backend"
echo "=== 6. Reload backend ==="
ENV_FILE="$APP_ENV_FILE"
if pm2 describe zsystems-backend > /dev/null 2>&1; then
  (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 reload zsystems-backend --update-env --kill-timeout 15000)
elif [ -n "$ENV_FILE" ]; then
  (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name zsystems-backend --cwd "$TARGET_DIR/backend" --node-args="--env-file=$ENV_FILE")
else
  (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name zsystems-backend --cwd "$TARGET_DIR/backend")
fi
stage "7-health-check"
echo "=== 7. Health check (public port, after local preflight passed) ==="
if ! check_health; then
  echo "New build is unhealthy on the public port - rolling back to the previous build"
  pm2 logs zsystems-backend --nostream --lines 50 || true
  rollback_to_previous
  exit 1
fi
# New build healthy on the public port with writes still blocked.
# Only now is the write-block lifted (probe-proven open); later
# failures (nginx) must not roll back a healthy deploy, so
# DEPLOY_HEALTH_OK is set before the lift attempt.
DEPLOY_HEALTH_OK=1
if [ "$WRITE_BLOCK_ACTIVE" = "1" ]; then
  if ! write_block_off_and_stop_renewer; then
    echo "::error::new build healthy but write-block could not be lifted - its TTL expiry still auto-lifts it within 10min"
    exit 1
  fi
  WRITE_BLOCK_ACTIVE=0
fi
MAINTENANCE_ACTIVE=0
ZS_HAD_MIGRATION=0
if [ "${ZS_PENDING_MIGRATIONS:-0}" -gt 0 ]; then ZS_HAD_MIGRATION=1; fi
zs_record_backend_boot "maintenance" "$ZS_HAD_MIGRATION" "$(zs_lockfile_changed_since_backend_sha)" || echo "::warning::release-state could not be written; manual rollback will refuse until the next successful deploy" >&2
stage "8-cleanup-nginx"
# The repo site config includes the write-block snippet; make
# sure the (inert) snippet file exists before any nginx -t.
write_block_ensure_snippet || echo "::warning::could not ensure write-block snippet file exists" >&2
pm2 save || true
rm -rf "$STAGE_DIR" "$RELEASE_TGZ"
# Wave2 2026-12-20: nginx apply is its own sequential batch
# after Wave1 code+DB deployed green (0371 long stable).
# ZS_APPLY_NGINX comes from the repo variable of the same name
# (default 0): set it to 1 only for the deliberate nginx batch.
# The public CSP/HSTS proof after this step runs on EVERY
# deploy regardless; only the apply/reload is gated. When the
# live config already matches the repo byte-for-byte the apply
# is skipped even if the variable was left at 1, so a stale
# variable cannot fail every deploy on a needless reload.
if [ "${ZS_APPLY_NGINX:-0}" != "1" ]; then
  echo "Skipping live nginx apply (ZS_APPLY_NGINX not 1) - deferred after 0371 stability"
  if [ -f /etc/nginx/sites-available/zsystemai-subdomains ] \
     && ! sudo -n cmp -s "$TARGET_DIR/deploy/nginx/zsystemai-subdomains.conf" /etc/nginx/sites-available/zsystemai-subdomains; then
    echo "::warning::live nginx site config differs from repo deploy/nginx/zsystemai-subdomains.conf and ZS_APPLY_NGINX is not 1; not applying (deliberate nginx batch). Public CSP/HSTS proof still runs."
  fi
elif [ -f /etc/nginx/snippets/zs-security-headers.conf ] \
     && [ -f /etc/nginx/sites-available/zsystemai-subdomains ] \
     && sudo -n cmp -s "$TARGET_DIR/deploy/nginx/security-headers.conf" /etc/nginx/snippets/zs-security-headers.conf \
     && sudo -n cmp -s "$TARGET_DIR/deploy/nginx/zsystemai-subdomains.conf" /etc/nginx/sites-available/zsystemai-subdomains; then
  echo "nginx config already matches repo (security-headers snippet + site); skipping reload, public header proof still runs"
else
# INV-CORE6-NGINX-SAFE-RELOAD: install the security-headers
# snippet first, keep the previous site config, and only
# reload after nginx -t passes. A failed test restores the
# previous config byte-for-byte and never reloads, so a bad
# config can neither take the site down nor poison the next
# manual reload.
# A failed nginx test, reload or post-reload health proof FAILS
# the deploy job (after restoring the previous config): the old
# WARNING-and-continue path let a deploy go green with the
# security headers silently never applied.
if [ -f "$TARGET_DIR/deploy/nginx/security-headers.conf" ]; then
  sudo mkdir -p /etc/nginx/snippets
  sudo cp "$TARGET_DIR/deploy/nginx/security-headers.conf" /etc/nginx/snippets/zs-security-headers.conf
fi
if [ -f "$TARGET_DIR/deploy/nginx/zsystemai-subdomains.conf" ] && [ -f /etc/nginx/sites-available/zsystemai-subdomains ]; then
  sudo cp /etc/nginx/sites-available/zsystemai-subdomains /etc/nginx/sites-available/zsystemai-subdomains.prev
  sudo cp "$TARGET_DIR/deploy/nginx/zsystemai-subdomains.conf" /etc/nginx/sites-available/zsystemai-subdomains
  if sudo nginx -t; then
    if ! sudo systemctl reload nginx; then
      echo "::error::nginx reload failed; restoring previous config"
      sudo cp /etc/nginx/sites-available/zsystemai-subdomains.prev /etc/nginx/sites-available/zsystemai-subdomains
      sudo nginx -t && sudo systemctl reload nginx || true
      exit 1
    fi
    # Post-reload proof with immediate rollback: the app must
    # still answer health and serve the SPA through nginx.
    sleep 2
    if curl -sk --max-time 10 --resolve app.zsystemai.com:443:127.0.0.1 https://app.zsystemai.com/api/health/ready | grep -q '"status":"ok"' \
       && curl -sk --max-time 10 --resolve app.zsystemai.com:443:127.0.0.1 -o /dev/null -w '%{http_code}' https://app.zsystemai.com/ | grep -q '^200$'; then
      echo "nginx apply verified: health ready + SPA 200"
    else
      echo "::error::post-nginx health check failed; restoring previous config and reloading"
      sudo cp /etc/nginx/sites-available/zsystemai-subdomains.prev /etc/nginx/sites-available/zsystemai-subdomains
      sudo nginx -t && sudo systemctl reload nginx || true
      exit 1
    fi
  else
    echo "::error::nginx -t failed for the new site config; restoring previous config, not reloading"
    sudo cp /etc/nginx/sites-available/zsystemai-subdomains.prev /etc/nginx/sites-available/zsystemai-subdomains
    sudo nginx -t || echo "::error::previous nginx config also fails nginx -t; manual check needed"
    exit 1
  fi
else
  if ! sudo nginx -t || ! sudo systemctl reload nginx; then
    echo "::error::nginx -t/reload failed (site config files not both present to apply); failing the deploy"
    exit 1
  fi
fi
fi
stage "9-done"
echo "Deployed $DEPLOY_SHA successfully"
