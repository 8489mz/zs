#!/usr/bin/env bash
# Manual rollback to the previous build (DEPLOY-14).
#
# Code only, by design: this script never touches the
# database. Once writes have reopened after a deploy, the
# database must NOT be taken back to a backup - that would
# lose everything written since. The fix for a bad deploy
# after writes reopen is a new forward migration, plus this
# code rollback when the previous build is schema-compatible
# (which is exactly what the refusals below enforce).
#
#   last_path=frontend-only -> swap frontend/dist only,
#     no write-block, no pm2, backend untouched
#   otherwise -> swap both dists under write-block +
#     renewer + 3s writer drain, reload, health, lift
# Refuses when: release-state is missing, the needed
# dist.prev is consumed/invalid, the last backend deploy had
# a migration or a lockfile change (previous build may not
# run on the new schema/deps), or a rollback already ran
# (repeat needs --roll-forward).
set -euo pipefail

START_EPOCH="$(date +%s)"
ROLL_FORWARD=0
[ "${1:-}" = "--roll-forward" ] && ROLL_FORWARD=1

TARGET_DIR="${ZS_TARGET_DIR:-/var/www/zsystems/app}"
[ -d "$TARGET_DIR" ] || TARGET_DIR="/var/www/zsystems"
BACKEND_PM2_NAME="zsystems-backend"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/deploy-common.sh"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/retain-assets.sh"
ZS_WRITE_BLOCK_SOURCE="${ZS_WRITE_BLOCK_SOURCE:-$TARGET_DIR/deploy/nginx/write-block.conf}"
export ZS_WRITE_BLOCK_PROBE_ATTEMPTS=32
export ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS=1
# shellcheck disable=SC1091
. "$SCRIPT_DIR/write-block.sh"

refuse() {
  echo "::error::rollback refused: $1" >&2
  exit 1
}

zs_rollback_health() {
  local base="${ZS_HEALTH_BASE:-http://127.0.0.1:3000}" live ready
  for _ in $(seq 1 120); do
    sleep 0.5
    live="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$base/api/health/live" < /dev/null || true)"
    ready="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$base/api/health/ready" < /dev/null || true)"
    if [ "$live" = "200" ] && [ "$ready" = "200" ]; then return 0; fi
  done
  return 1
}

# Interruption state: which directories THIS rollback actually
# exchanged (0 none, 1 exchange in progress, 2 exchanged),
# whether the write-block/renewer are on, and whether the run
# completed. The exit trap uses exactly this - never guesses.
RB_BACKEND_STATE=0
RB_FRONTEND_STATE=0
RB_DONE=0
RB_KEEP_BLOCK=0

zs_exchange() {
  # $1 = live dir, $2 = state var. Exchange live and live.prev
  # so the outgoing build becomes the new .prev (roll-forward).
  local live="$1" tmp="$1.rollback-tmp"
  printf -v "$2" '1'
  rm -rf "$tmp"
  mv "$live" "$tmp"
  mv "$live.prev" "$live"
  mv "$tmp" "$live.prev"
  printf -v "$2" '2'
}

zs_exchange_undo() {
  # $1 = live dir, $2 = state. Undo a completed or partial
  # exchange: tmp holds the outgoing build until the last mv.
  local live="$1" tmp="$1.rollback-tmp"
  if [ -d "$tmp" ] && [ ! -d "$live" ]; then
    mv "$tmp" "$live"
  elif [ -d "$tmp" ] && [ ! -d "$live.prev" ]; then
    mv "$live" "$live.prev"
    mv "$tmp" "$live"
  elif [ "$2" != "0" ] && [ -d "$live" ] && [ -d "$live.prev" ]; then
    # Exchange completed but interruption hit before state 2.
    zs_exchange "$live" RB_UNDO_SCRATCH
  fi
}

reload_backend() {
  if zs_pm2 describe "$BACKEND_PM2_NAME" > /dev/null 2>&1; then
    zs_pm2 reload "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || zs_pm2 restart "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || true
  else
    zs_pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name "$BACKEND_PM2_NAME" --cwd "$TARGET_DIR/backend" --node-args="--env-file=$TARGET_DIR/backend/.env" || true
  fi
}

rb_block_is_ours() {
  # Ownership is the TOKEN, not a marker existing before start:
  # an expired (or dead deploy's) marker is replaced by
  # write_block_on under this run's token, so it is ours to
  # lift once the running version is healthy. A different
  # on-disk token (write_block_on never reached, frontend-only
  # path) is never touched.
  [ -n "${WRITE_BLOCK_TOKEN:-}" ] && [ "$(write_block_current_token 2>/dev/null)" = "$WRITE_BLOCK_TOKEN" ]
}

rb_lift_own_block() {
  # Stop the renewer, then lift only our own block. Caller has
  # proven the running version healthy.
  write_block_stop_renewer || true
  if rb_block_is_ours; then
    write_block_off || echo "::warning::write-block could not be lifted; its TTL expiry auto-lifts it" >&2
  fi
}

rollback_exit_trap() {
  # SSH loss / TERM / HUP / failure after a swap must not leave
  # a half-swapped build with writes blocked until the TTL:
  # undo what this run exchanged, restart + health-check the
  # outgoing backend, stop the renewer, lift the block, then
  # release the lock.
  local rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  # The token on disk is the truth, not the variable: a kill
  # during write_block_on (flag installed under our token,
  # probe unfinished) must still lift
  # it - otherwise writes stay blocked until the TTL. A
  # marker carrying another token is not ours: never touch.
  local block_ours=0
  if rb_block_is_ours; then block_ours=1; fi
  if [ "$RB_DONE" != "1" ] && { [ "$RB_BACKEND_STATE" != "0" ] || [ "$RB_FRONTEND_STATE" != "0" ] || [ "$block_ours" = "1" ]; }; then
    echo "::error::rollback interrupted (rc=$rc) - putting the outgoing build back" >&2
    zs_exchange_undo "$TARGET_DIR/frontend/dist" "$RB_FRONTEND_STATE" || true
    zs_exchange_undo "$TARGET_DIR/backend/dist" "$RB_BACKEND_STATE" || true
    local healthy=1
    if [ "$RB_BACKEND_STATE" != "0" ]; then
      reload_backend
      zs_rollback_health || healthy=0
    fi
    if [ "$healthy" = "1" ] && [ "$RB_KEEP_BLOCK" != "1" ]; then
      rb_lift_own_block
    else
      write_block_stop_renewer || true
      echo "::error::outgoing build unhealthy after interruption undo - write-block stays until its TTL expiry" >&2
    fi
    if [ "$rc" -eq 0 ]; then rc=1; fi
  fi
  zs_release_lock
  exit "$rc"
}

STATE_FILE="$(zs_state_file)"
[ -f "$STATE_FILE" ] || refuse "release-state missing ($STATE_FILE)"
LAST_PATH="$(zs_state_get last_path)"
ROLLED_BACK="$(zs_state_get rolled_back)"
CURRENT_SHA="$(zs_state_get current_sha)"
PREVIOUS_SHA="$(zs_state_get previous_sha)"
if [ "$ROLLED_BACK" = "true" ] && [ "$ROLL_FORWARD" != "1" ]; then
  refuse "already rolled back; use --roll-forward to go forward again"
fi

LOCK_FILE="${ZS_DEPLOY_LOCK_FILE:-/var/www/zsystems/.deploy.lock}"
# The rollback workflow holds the shared flock while it checks
# expectations, then sets ZS_DEPLOY_LOCK_HELD so this script
# does not refuse on its own caller's lock.
if [ "${ZS_DEPLOY_LOCK_HELD:-}" != "1" ]; then
  zs_acquire_lock "$LOCK_FILE" "$$" || refuse "another deploy or rollback is running"
fi
# Write-block ownership is by token (rb_block_is_ours): a
# marker left by an expired/dead deploy is replaced under
# this run's token and lifted once the running build is
# healthy; a marker we never replaced is never touched.
trap rollback_exit_trap EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

finish() {
  # $1 = rolled_back value after this run
  zs_state_write \
    "current_sha=$PREVIOUS_SHA" \
    "previous_sha=$CURRENT_SHA" \
    "rolled_back=$1" \
    "env_sha256=$(zs_env_fingerprint "$TARGET_DIR/backend/.env")" || true
  echo "rollback finished in $(( $(date +%s) - START_EPOCH ))s (now on ${PREVIOUS_SHA:-unknown})"
}

if [ "$LAST_PATH" = "frontend-only" ]; then
  [ "$(zs_state_get frontend_prev_valid)" = "true" ] || refuse "frontend dist.prev is consumed or invalid"
  [ -d "$TARGET_DIR/frontend/dist.prev" ] || refuse "frontend dist.prev missing"
  zs_retain_assets "$TARGET_DIR/frontend/dist" "$TARGET_DIR/frontend/dist.prev"
  zs_exchange "$TARGET_DIR/frontend/dist" RB_FRONTEND_STATE
  if [ ! -f "$TARGET_DIR/frontend/dist/index.html" ] || ! zs_rollback_health; then
    echo "::error::returning frontend failed verification - putting the outgoing frontend back" >&2
    zs_exchange "$TARGET_DIR/frontend/dist" RB_FRONTEND_STATE
    RB_FRONTEND_STATE=0
    exit 1
  fi
  RB_DONE=1
  if [ "$ROLL_FORWARD" = "1" ]; then finish false; else finish true; fi
  exit 0
fi

# Backend-touching rollback.
[ "$(zs_state_get backend_had_migration)" = "1" ] && refuse "last backend deploy had a migration; previous build may not run on the new schema - fix forward instead"
[ "$(zs_state_get backend_lockfile_changed)" = "1" ] && refuse "last backend deploy changed the lockfile; previous build may not run on the new dependencies"
[ "$(zs_state_get backend_prev_valid)" = "true" ] || refuse "backend dist.prev is consumed or invalid"
[ "$(zs_state_get frontend_prev_valid)" = "true" ] || refuse "frontend dist.prev is consumed or invalid"
[ -d "$TARGET_DIR/backend/dist.prev" ] || refuse "backend dist.prev missing"
[ -d "$TARGET_DIR/frontend/dist.prev" ] || refuse "frontend dist.prev missing"

write_block_on || refuse "could not prove the write-block active"
write_block_start_renewer "$$"
drain_rc=0
zs_drain_writers 3 || drain_rc=$?
if [ "$drain_rc" -ne 0 ]; then
  echo "::warning::writer drain did not complete in 3s - continuing the rollback anyway" >&2
fi
zs_retain_assets "$TARGET_DIR/frontend/dist" "$TARGET_DIR/frontend/dist.prev"
zs_exchange "$TARGET_DIR/backend/dist" RB_BACKEND_STATE
zs_exchange "$TARGET_DIR/frontend/dist" RB_FRONTEND_STATE
reload_backend
if ! zs_rollback_health; then
  echo "::error::returning build unhealthy - putting the outgoing build back" >&2
  zs_exchange "$TARGET_DIR/backend/dist" RB_BACKEND_STATE
  zs_exchange "$TARGET_DIR/frontend/dist" RB_FRONTEND_STATE
  RB_BACKEND_STATE=0
  RB_FRONTEND_STATE=0
  reload_backend
  if zs_rollback_health; then
    rb_lift_own_block
  else
    echo "::error::outgoing build also unhealthy - write-block stays until its TTL expiry" >&2
    RB_KEEP_BLOCK=1
    write_block_stop_renewer
  fi
  exit 1
fi
rb_lift_own_block
RB_DONE=1
zs_state_write "backend_sha=$PREVIOUS_SHA" "backend_had_migration=0" "backend_lockfile_changed=0" || true
if [ "$ROLL_FORWARD" = "1" ]; then finish false; else finish true; fi
