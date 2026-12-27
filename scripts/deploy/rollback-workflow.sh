#!/usr/bin/env bash
# Server side of the manual rollback workflow (DEPLOY-14).
# Streamed to the server like oracle-remote.sh and run
# detached, so a dropped GitHub connection cannot interrupt
# it. Inputs arrive as validated env (never interpolated):
#   ZS_RB_ACTION              status|rollback|roll-forward
#   ZS_RB_EXPECTED_LAST_PATH  frontend-only|restart|maintenance
#   ZS_RB_EXPECTED_CURRENT_SHA  hex, must match release-state
#   ZS_RB_REASON              written reason (rollback paths)
# Expectations are checked AFTER taking the shared deploy
# flock: a mismatch refuses with zero change. Logs are
# public (public repo): never print env files or secrets.
set -uo pipefail

TARGET_DIR="${ZS_TARGET_DIR:-/var/www/zsystems/app}"
[ -d "$TARGET_DIR" ] || TARGET_DIR="/var/www/zsystems"
SCRIPT_DIR="${ZS_RB_SCRIPT_DIR:-$TARGET_DIR/scripts/deploy}"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/deploy-common.sh"

refuse() {
  echo "::error::rollback workflow refused: $1" >&2
  exit 1
}

ACTION="${ZS_RB_ACTION:-status}"
case "$ACTION" in
  status|rollback|roll-forward) ;;
  *) refuse "unknown action '$ACTION'" ;;
esac

print_status() {
  local state_file
  state_file="$(zs_state_file)"
  echo "== release-state ($state_file) =="
  if [ -f "$state_file" ]; then
    # Every key except the env fingerprint (never printed).
    grep -v '^env_sha256=' "$state_file" || true
  else
    echo "(missing)"
  fi
  echo "== disk =="
  df -h "$TARGET_DIR" | awk 'NR==1 {print} NR==2 {print "free disk: " $4 " available on " $6}'
  echo "== dist sizes =="
  local d
  for d in frontend/dist frontend/dist.prev backend/dist backend/dist.prev; do
    if [ -d "$TARGET_DIR/$d" ]; then
      echo "$d: $(du -sh "$TARGET_DIR/$d" 2>/dev/null | cut -f1)"
    else
      echo "$d: absent"
    fi
  done
  local retained=0 manifest
  for manifest in "$TARGET_DIR/frontend/dist/.retained-assets" "$TARGET_DIR/frontend/dist.prev/.retained-assets"; do
    if [ -f "$manifest" ]; then
      retained=$((retained + $(wc -l < "$manifest")))
    fi
  done
  echo "retained asset files (both manifests): $retained"
}

if [ "$ACTION" = "status" ]; then
  print_status
  exit 0
fi

EXPECTED_LAST_PATH="${ZS_RB_EXPECTED_LAST_PATH:-}"
EXPECTED_SHA="${ZS_RB_EXPECTED_CURRENT_SHA:-}"
REASON="${ZS_RB_REASON:-}"
case "$EXPECTED_LAST_PATH" in
  frontend-only|restart|maintenance) ;;
  *) refuse "expected_last_path must be frontend-only, restart or maintenance" ;;
esac
case "$EXPECTED_SHA" in
  ''|*[!0-9a-f]*) refuse "expected_current_sha must be lowercase hex" ;;
esac
[ "${#EXPECTED_SHA}" -ge 7 ] || refuse "expected_current_sha too short"
[ -n "$(printf '%s' "$REASON" | tr -d '[:space:]')" ] || refuse "a written reason is required"

# Shared flock FIRST, expectations checked under it: no deploy
# or rollback can slip between the check and the execution.
LOCK_FILE="${ZS_DEPLOY_LOCK_FILE:-/var/www/zsystems/.deploy.lock}"
zs_acquire_lock "$LOCK_FILE" "$$" || refuse "another deploy or rollback is running"
trap zs_release_lock EXIT

STATE_FILE="$(zs_state_file)"
[ -f "$STATE_FILE" ] || refuse "release-state missing ($STATE_FILE)"
LAST_PATH="$(zs_state_get last_path)"
CURRENT_SHA="$(zs_state_get current_sha)"
ROLLED_BACK="$(zs_state_get rolled_back)"
[ "$LAST_PATH" = "$EXPECTED_LAST_PATH" ] ||
  refuse "last_path is '$LAST_PATH', expected '$EXPECTED_LAST_PATH' - zero change"
case "$CURRENT_SHA" in
  "$EXPECTED_SHA"*) ;;
  *) refuse "current_sha is '$CURRENT_SHA', expected '$EXPECTED_SHA' - zero change" ;;
esac
if [ "$ACTION" = "roll-forward" ] && [ "$ROLLED_BACK" != "true" ]; then
  refuse "roll-forward needs a prior rollback (rolled_back=$ROLLED_BACK) - zero change"
fi
if [ "$ACTION" = "rollback" ] && [ "$ROLLED_BACK" = "true" ]; then
  refuse "already rolled back; use roll-forward - zero change"
fi

echo "rollback workflow: action=$ACTION last_path=$LAST_PATH current_sha=$CURRENT_SHA"
echo "reason: $REASON"
# rollback.sh would refuse on the lock we already hold.
export ZS_DEPLOY_LOCK_HELD=1
if [ "$ACTION" = "roll-forward" ]; then
  bash "$SCRIPT_DIR/rollback.sh" --roll-forward
else
  bash "$SCRIPT_DIR/rollback.sh"
fi
