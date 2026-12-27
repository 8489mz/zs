#!/usr/bin/env bash
# Shared deploy helpers (DEPLOY-14): release-state, shared
# lock, writer drain, swap/pm2 helpers. Sourced by
# oracle-remote.sh (after reset), fast-path.sh, rollback.sh.
# Never prints secrets; stdin-reading commands get </dev/null.

ZS_STATE_KEYS="current_sha previous_sha last_path backend_sha backend_had_migration backend_lockfile_changed frontend_prev_valid backend_prev_valid rolled_back env_sha256"

zs_state_file() {
  printf '%s' "${ZS_RELEASE_STATE_FILE:-/var/www/zsystems/.release-state}"
}

zs_state_get() {
  # $1 = key. Prints the value or nothing.
  local file
  file="$(zs_state_file)"
  [ -f "$file" ] || return 0
  sed -n "s/^$1=//p" "$file" 2>/dev/null | tail -n 1
}

zs_state_write() {
  # $* = key=value updates merged over the current state.
  # Atomic: write a fresh temp file beside the target, chmod
  # 600, then mv over it. A crash mid-write never leaves a
  # half-written state file.
  local file dir tmp key value kv
  file="$(zs_state_file)"
  dir="$(dirname "$file")"
  mkdir -p "$dir" || return 1
  declare -A merged=()
  for key in $ZS_STATE_KEYS; do
    value="$(zs_state_get "$key")"
    [ -n "$value" ] && merged["$key"]="$value"
  done
  for kv in "$@"; do
    merged["${kv%%=*}"]="${kv#*=}"
  done
  tmp="$(mktemp "$dir/.release-state.XXXXXX")" || return 1
  {
    for key in $ZS_STATE_KEYS; do
      if [ -n "${merged[$key]:-}" ]; then printf '%s=%s\n' "$key" "${merged[$key]}"; fi
    done
  } > "$tmp" || { rm -f "$tmp"; return 1; }
  chmod 600 "$tmp" || { rm -f "$tmp"; return 1; }
  mv "$tmp" "$file" || { rm -f "$tmp"; return 1; }
  chmod 600 "$file" 2>/dev/null || true
  return 0
}

zs_env_fingerprint() {
  # $1 = env file. Prints its sha256, or nothing when absent.
  [ -f "$1" ] || return 0
  sha256sum "$1" 2>/dev/null | cut -d' ' -f1
}

# --- Shared lock -------------------------------------------------
# One flock for oracle-remote.sh and rollback.sh. The lock is
# held by a tiny holder process, NOT by an fd in the deploy
# shell: no child the deploy spawns (renewer, preflight, pm2
# daemon, npm) can inherit the lock fd and keep it after the
# deploy ends. The holder watches the owner pid and exits the
# moment the owner dies, so a SIGKILLed deploy never wedges
# the next one.
ZS_LOCK_HOLDER_PID=""

zs_acquire_lock() {
  # $1 = lock file, $2 = owner pid to watch.
  local lock_file="$1" owner_pid="$2" ready waited=0
  mkdir -p "$(dirname "$lock_file")" || return 1
  ready="$(mktemp "${TMPDIR:-/tmp}/zs-deploy-lock-ready.XXXXXX")" || return 1
  rm -f "$ready"
  flock -n "$lock_file" bash -c '
    touch "$1"
    while kill -0 "$2" 2>/dev/null; do sleep 0.2; done
  ' _ "$ready" "$owner_pid" < /dev/null > /dev/null 2>&1 &
  ZS_LOCK_HOLDER_PID=$!
  while [ ! -f "$ready" ]; do
    if ! kill -0 "$ZS_LOCK_HOLDER_PID" 2>/dev/null; then
      rm -f "$ready"
      ZS_LOCK_HOLDER_PID=""
      return 1
    fi
    waited=$((waited + 1))
    if [ "$waited" -gt 50 ]; then
      kill "$ZS_LOCK_HOLDER_PID" 2>/dev/null || true
      rm -f "$ready"
      ZS_LOCK_HOLDER_PID=""
      return 1
    fi
    sleep 0.1
  done
  rm -f "$ready"
  return 0
}

zs_release_lock() {
  if [ -n "${ZS_LOCK_HOLDER_PID:-}" ]; then
    kill "$ZS_LOCK_HOLDER_PID" 2>/dev/null || true
    ZS_LOCK_HOLDER_PID=""
  fi
  return 0
}

# --- Writer drain ------------------------------------------------
# After the write-block is probe-proven, in-flight writers must
# finish before the backend stops/restarts. Reads keep flowing
# under the block, so "zero transactions" would false-timeout:
# a transaction only blocks when it started at/before T0 (taken
# from the DB clock 1s after the block), or has written
# (backend_xid), or sits idle-in-transaction. Idle connections
# have no xact_start and never block. Success is 3 consecutive
# zero readings 0.25s apart.
# ZS_DRAIN_PSQL_CMD overrides the psql invocation (tests and
# the isolated rehearsal); production uses the postgres
# container as the restore path already does.
zs_drain_query() {
  # $1 = SQL. Prints the single -tA result row.
  if [ -n "${ZS_DRAIN_PSQL_CMD:-}" ]; then
    # shellcheck disable=SC2086
    $ZS_DRAIN_PSQL_CMD -tA -c "$1" < /dev/null
  else
    sudo docker exec zsystems-postgres psql -U postgres -d zsystems_db -tA -c "$1" < /dev/null
  fi
}

zs_drain_writers() {
  # $1 = timeout seconds. Returns 0 drained, 1 timeout,
  # 2 query error (caller decides what each means per path).
  local timeout_s="$1" t0 count zeros=0 deadline now
  sleep "${ZS_DRAIN_INITIAL_SLEEP:-1}"
  t0="$(zs_drain_query "SELECT clock_timestamp()" 2>/dev/null)" || return 2
  case "$t0" in
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]\ *) ;;
    *) return 2 ;;
  esac
  deadline="$(awk -v t="$timeout_s" -v n="$(date +%s.%N)" 'BEGIN { printf "%.3f", n + t }')"
  while :; do
    count="$(zs_drain_query "SELECT count(*) FROM pg_stat_activity WHERE datname = 'zsystems_db' AND application_name = 'backend-new' AND xact_start IS NOT NULL AND (xact_start <= '$t0' OR backend_xid IS NOT NULL OR state LIKE 'idle in transaction%')" 2>/dev/null)" || return 2
    case "$count" in ''|*[!0-9]*) return 2 ;; esac
    if [ "$count" -eq 0 ]; then
      zeros=$((zeros + 1))
      if [ "$zeros" -ge 3 ]; then
        echo "drain: writers drained (3 consecutive zero readings)"
        return 0
      fi
    else
      zeros=0
    fi
    now="$(date +%s.%N)"
    if awk -v n="$now" -v d="$deadline" 'BEGIN { exit !(n >= d) }'; then
      echo "::error::drain: $count blocking writer transaction(s) still open after ${timeout_s}s" >&2
      return 1
    fi
    sleep 0.25
  done
}

# --- Swap / pm2 / APK helpers ------------------------------------
# Per-directory swap state, recorded as each mv completes so
# an interruption BETWEEN the two mv commands is recoverable:
# 0 = this deploy swapped nothing (a .prev on disk is stale,
# from a previous deploy - never restore it), 1 = swap in
# progress (this deploy owns the .prev slot; live may be
# missing with the outgoing build in .prev), 2 = swapped.
ZS_BACKEND_SWAP_STATE="${ZS_BACKEND_SWAP_STATE:-0}"
ZS_FRONTEND_SWAP_STATE="${ZS_FRONTEND_SWAP_STATE:-0}"

zs_swap_state_var() {
  case "$1" in
    */backend/dist) printf 'ZS_BACKEND_SWAP_STATE' ;;
    *) printf 'ZS_FRONTEND_SWAP_STATE' ;;
  esac
}

zs_swap_in() {
  # $1 = live dir, $2 = fresh dir. Same semantics as the
  # maintenance swap: one .prev generation, mv only.
  local live="$1" fresh="$2" var
  var="$(zs_swap_state_var "$live")"
  printf -v "$var" '1'
  rm -rf "$live.prev"
  if [ -d "$live" ]; then mv "$live" "$live.prev"; fi
  mv "$fresh" "$live"
  printf -v "$var" '2'
}

zs_restore_swap_state() {
  # $1 = live dir, $2 = state. Restores only what THIS deploy
  # swapped; state 0 (stale .prev) restores nothing.
  local live="$1"
  case "$2" in
    1) # live missing = between the mv; live+prev = after the
       # last mv but before state 2 was recorded. Both restore.
       if [ ! -d "$live" ] && [ -d "$live.prev" ]; then mv "$live.prev" "$live";
       elif [ -d "$live" ] && [ -d "$live.prev" ]; then rm -rf "$live"; mv "$live.prev" "$live"; fi ;;
    2) if [ -d "$live.prev" ]; then rm -rf "$live"; mv "$live.prev" "$live"; fi ;;
  esac
}

zs_lockfile_changed_since_backend_sha() {
  # Prints 1 when the previous build must not roll back over
  # the installed dependencies: npm ci ran in THIS attempt, or
  # backend/package-lock.json differs between the recorded
  # backend_sha and DEPLOY_SHA (covers npm ci succeeding in a
  # failed attempt, then being skipped on the retry). Missing
  # or git-unknown backend_sha prints 1 - never guess safe.
  if [ "${ZS_LOCKFILE_CHANGED:-0}" = "1" ]; then printf '1'; return 0; fi
  local backend_sha
  backend_sha="$(zs_state_get backend_sha)"
  if [ -z "$backend_sha" ] || [ -z "${DEPLOY_SHA:-}" ] \
    || ! git -C "$TARGET_DIR" cat-file -e "$backend_sha^{commit}" 2>/dev/null \
    || ! git -C "$TARGET_DIR" cat-file -e "$DEPLOY_SHA^{commit}" 2>/dev/null; then
    printf '1'
    return 0
  fi
  if git -C "$TARGET_DIR" diff --quiet "$backend_sha" "$DEPLOY_SHA" -- backend/package-lock.json 2>/dev/null; then
    printf '0'
  else
    printf '1'
  fi
}

zs_swap_back() {
  # $1 = live dir. Consumes .prev.
  local live="$1"
  if [ -d "$live.prev" ]; then rm -rf "$live"; mv "$live.prev" "$live"; return 0; fi
  return 1
}

zs_restore_apk() {
  # $1 = staged frontend dist. The van rep APK lives outside
  # the swapped dist; restore it into the fresh dist in EVERY
  # path or /downloads/zsystems-van-rep.apk 404s after deploy.
  local dist="$1"
  local downloads="${ZS_DOWNLOADS_DIR:-/var/www/zsystems/downloads}"
  if [ -f "$downloads/zsystems-van-rep.apk" ]; then
    mkdir -p "$dist/downloads"
    cp "$downloads/zsystems-van-rep.apk" "$dist/downloads/zsystems-van-rep.apk"
    if [ -f "$downloads/zsystems-van-rep.meta.json" ]; then
      cp "$downloads/zsystems-van-rep.meta.json" "$dist/downloads/zsystems-van-rep.meta.json"
    fi
    echo "Van rep APK restored into fresh dist downloads"
  fi
  return 0
}

zs_pm2() {
  # pm2 through a subshell that can never leak the preflight
  # gates or migrator credentials into the production process
  # environment (pm2 reload --update-env + pm2 save would
  # otherwise persist them).
  (unset ZS_PREFLIGHT DISABLE_SCHEDULERS MIGRATION_DATABASE_USER MIGRATION_DATABASE_PASSWORD; exec pm2 "$@") < /dev/null
}

zs_record_backend_boot() {
  # $1 = path name, $2 = had_migration 0/1, $3 = lockfile_changed 0/1
  # Called after a successful backend-touching deploy: current/
  # previous rotate, backend_* fields describe THIS deploy, the
  # .env fingerprint is refreshed, both .prev dirs are valid.
  local old_current
  old_current="$(zs_state_get current_sha)"
  zs_state_write \
    "current_sha=${DEPLOY_SHA:-}" \
    "previous_sha=$old_current" \
    "last_path=$1" \
    "backend_sha=${DEPLOY_SHA:-}" \
    "backend_had_migration=$2" \
    "backend_lockfile_changed=$3" \
    "frontend_prev_valid=true" \
    "backend_prev_valid=true" \
    "rolled_back=false" \
    "env_sha256=$(zs_env_fingerprint "$TARGET_DIR/backend/.env")"
}

zs_drain_before_stop() {
  # Maintenance: clear stale preflight writer (shares
  # application_name), drain 20s; non-zero = abort, old
  # build serving, caller lifts the write-block.
  if type clear_stale_preflight_port > /dev/null 2>&1; then
    clear_stale_preflight_port || return 1
  fi
  zs_drain_writers 20
}

zs_same_build_frontend_skip() {
  # Same-build redeploy (SHA live, not rolled back, index+sw
  # identical - VITE_* would differ): skip swap, preserve
  # dist.prev/release-state, health-check, clean stage.
  [ -n "${DEPLOY_SHA:-}" ] && [ "$DEPLOY_SHA" = "$(zs_state_get current_sha)" ] || return 1
  [ "$(zs_state_get rolled_back)" = "false" ] || return 1
  cmp -s "$STAGE_DIR/frontend/dist/index.html" "$TARGET_DIR/frontend/dist/index.html" || return 1
  cmp -s "$STAGE_DIR/frontend/dist/sw.js" "$TARGET_DIR/frontend/dist/sw.js" || return 1
  check_health || return 1
  # shellcheck disable=SC2034
  DEPLOY_HEALTH_OK=1
  rm -rf "$STAGE_DIR" "$RELEASE_TGZ"
  echo "Deployed $DEPLOY_SHA successfully (frontend-only, same build already live - swap skipped, dist.prev preserved)"
  return 0
}
