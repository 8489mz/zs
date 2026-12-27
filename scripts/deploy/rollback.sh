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

zs_exchange() {
  # $1 = live dir. Exchange live and live.prev so the
  # outgoing build becomes the new .prev (roll-forward).
  local live="$1" tmp="$1.rollback-tmp"
  rm -rf "$tmp"
  mv "$live" "$tmp"
  mv "$live.prev" "$live"
  mv "$tmp" "$live.prev"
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
zs_acquire_lock "$LOCK_FILE" "$$" || refuse "another deploy or rollback is running"
trap 'zs_release_lock' EXIT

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
  zs_exchange "$TARGET_DIR/frontend/dist"
  if [ ! -f "$TARGET_DIR/frontend/dist/index.html" ] || ! zs_rollback_health; then
    echo "::error::returning frontend failed verification - putting the outgoing frontend back" >&2
    zs_exchange "$TARGET_DIR/frontend/dist"
    exit 1
  fi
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
zs_exchange "$TARGET_DIR/backend/dist"
zs_exchange "$TARGET_DIR/frontend/dist"
reload_backend() {
  if zs_pm2 describe "$BACKEND_PM2_NAME" > /dev/null 2>&1; then
    zs_pm2 reload "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || zs_pm2 restart "$BACKEND_PM2_NAME" --update-env --kill-timeout 15000 || true
  else
    zs_pm2 start dist/main.js --kill-timeout 15000 --max-memory-restart 3G --name "$BACKEND_PM2_NAME" --cwd "$TARGET_DIR/backend" --node-args="--env-file=$TARGET_DIR/backend/.env" || true
  fi
}
reload_backend
if ! zs_rollback_health; then
  echo "::error::returning build unhealthy - putting the outgoing build back" >&2
  zs_exchange "$TARGET_DIR/backend/dist"
  zs_exchange "$TARGET_DIR/frontend/dist"
  reload_backend
  if zs_rollback_health; then
    write_block_stop_renewer
    write_block_off || true
  else
    echo "::error::outgoing build also unhealthy - write-block stays until its TTL expiry" >&2
    write_block_stop_renewer
  fi
  exit 1
fi
write_block_stop_renewer
write_block_off || echo "::warning::write-block could not be lifted; its TTL expiry auto-lifts it" >&2
zs_state_write "backend_sha=$PREVIOUS_SHA" "backend_had_migration=0" "backend_lockfile_changed=0" || true
if [ "$ROLL_FORWARD" = "1" ]; then finish false; else finish true; fi
