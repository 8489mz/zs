#!/usr/bin/env bash
# GitHub-side runner for the manual rollback workflow
# (DEPLOY-14). Validates inputs, refuses while a deploy run
# is active, uploads rollback-workflow.sh, launches it
# DETACHED on the server (setsid + nohup, log + exit-code
# files) and polls: a dropped GitHub/SSH connection cannot
# interrupt the server execution, and the workflow fails
# with the server exit code. Inputs arrive via env only.
set -uo pipefail

refuse() {
  echo "::error::rollback workflow refused: $1" >&2
  exit 1
}

[ "${GITHUB_REF:-}" = "refs/heads/main" ] ||
  refuse "manual rollback runs from main only (ref=${GITHUB_REF:-unset})"

ACTION="${ZS_RB_ACTION:-status}"
case "$ACTION" in
  status|rollback|roll-forward) ;;
  *) refuse "unknown action '$ACTION'" ;;
esac
RUN_ID="${ZS_RB_RUN_ID:-$$}"
case "$RUN_ID" in ''|*[!0-9-]*) refuse "run id must be numeric" ;; esac

check_no_active_deploy() {
  # GitHub keeps one pending run per concurrency group and may
  # cancel the older: never queue a rollback behind a deploy.
  # Read the latest deploy runs and inspect each status: the
  # status-filtered count returned a stale value live (run
  # 52159085544 refused with no deploy running), so any run
  # whose status is not completed counts as active. Retry 3
  # times over ~15s before refusing; API failure refuses.
  local attempt runs id status url active
  for attempt in 1 2 3; do
    active=""
    if runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/deploy-oracle.yml/runs?per_page=10" \
        --jq '.workflow_runs[] | "\(.id) \(.status) \(.html_url)"' 2>/dev/null)"; then
      while IFS=' ' read -r id status url; do
        [ -n "$id" ] || continue
        if [ "$status" != "completed" ]; then
          active="deploy run $id is $status ($url)"
          break
        fi
      done <<EOF
$runs
EOF
      [ -z "$active" ] && return 0
    else
      active="could not check for a running deploy (GitHub API failed)"
    fi
    [ "$attempt" = "3" ] || sleep "${ZS_RB_ACTIVE_RETRY_SECONDS:-7}"
  done
  refuse "$active - retry when it finishes"
}

if [ "$ACTION" != "status" ]; then
  case "${ZS_RB_EXPECTED_LAST_PATH:-}" in
    frontend-only|restart|maintenance) ;;
    *) refuse "expected_last_path must be frontend-only, restart or maintenance" ;;
  esac
  case "${ZS_RB_EXPECTED_CURRENT_SHA:-}" in
    ''|*[!0-9a-f]*) refuse "expected_current_sha must be lowercase hex" ;;
  esac
  [ "${#ZS_RB_EXPECTED_CURRENT_SHA}" -ge 7 ] || refuse "expected_current_sha too short"
  [ -n "$(printf '%s' "${ZS_RB_REASON:-}" | tr -d '[:space:]')" ] ||
    refuse "a written reason is required"
  check_no_active_deploy
fi

# Precheck job (no deploy concurrency group): validation plus
# the active-deploy check only, never touches the server. The
# execute job (with the group) re-runs the same check, so a
# deploy that started between the two jobs still refuses.
if [ "${ZS_RB_PRECHECK_ONLY:-}" = "1" ]; then
  echo "rollback precheck passed: no active deploy run"
  exit 0
fi

REMOTE_TMP="${ZS_RB_REMOTE_TMP:-/tmp}"
case "$REMOTE_TMP" in *[!A-Za-z0-9/_.-]*) refuse "remote tmp path charset" ;; esac
SCRIPT_REMOTE="$REMOTE_TMP/zs-rollback-$RUN_ID.sh"
LOG_REMOTE="$REMOTE_TMP/zs-rollback-$RUN_ID.log"
RC_REMOTE="$REMOTE_TMP/zs-rollback-$RUN_ID.rc"
SSH=(ssh -o StrictHostKeyChecking=yes -o ConnectTimeout=20 -p "${ORACLE_PORT:-22}"
  "${ORACLE_USER:-ubuntu}@${ORACLE_HOST:?ORACLE_HOST required}")

"${SSH[@]}" "cat > $SCRIPT_REMOTE" < scripts/deploy/rollback-workflow.sh ||
  refuse "could not upload the server script"

# Reason travels base64 (free text never enters the command
# string); the rest are validated enums/hex/paths above.
REASON_B64="$(printf '%s' "${ZS_RB_REASON:-}" | base64 | tr -d '\n')"
REMOTE_ENV="ZS_RB_ACTION=$ACTION"
REMOTE_ENV="$REMOTE_ENV ZS_RB_EXPECTED_LAST_PATH=${ZS_RB_EXPECTED_LAST_PATH:-}"
REMOTE_ENV="$REMOTE_ENV ZS_RB_EXPECTED_CURRENT_SHA=${ZS_RB_EXPECTED_CURRENT_SHA:-}"
REMOTE_ENV="$REMOTE_ENV ZS_RB_REASON=\$(printf %s $REASON_B64 | base64 -d)"
for var in ZS_TARGET_DIR ZS_RELEASE_STATE_FILE ZS_DEPLOY_LOCK_FILE ZS_RB_SCRIPT_DIR; do
  value="${!var:-}"
  if [ -n "$value" ]; then
    case "$value" in *[!A-Za-z0-9/_.-]*) refuse "$var charset" ;; esac
    REMOTE_ENV="$REMOTE_ENV $var=$value"
  fi
done

"${SSH[@]}" "rm -f $RC_REMOTE; setsid nohup bash -c '$REMOTE_ENV bash $SCRIPT_REMOTE > $LOG_REMOTE 2>&1; echo \$? > $RC_REMOTE' < /dev/null > /dev/null 2>&1 & echo launched" ||
  refuse "could not launch the server script"

POLL="${ZS_RB_POLL_SECONDS:-5}"
for _ in $(seq 1 120); do
  sleep "$POLL"
  rc="$("${SSH[@]}" "cat $RC_REMOTE 2>/dev/null" || true)"
  case "$rc" in
    ''|*[!0-9]*) continue ;;
  esac
  "${SSH[@]}" "cat $LOG_REMOTE" || true
  echo "rollback workflow server exit code: $rc"
  exit "$rc"
done
"${SSH[@]}" "cat $LOG_REMOTE" || true
refuse "server execution did not finish in time; it continues detached, check $LOG_REMOTE"
