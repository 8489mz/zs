# INV-CLOSURE-BATCH2-F8-WRITE-BLOCK: nginx write-block drain toggle
# for the Oracle deploy. Sourced by oracle-remote.sh; also sourced
# directly by the deploy spec with stubbed sudo/nginx/curl.
#
# Sequence contract (oracle-remote.sh owns the call order):
#   write_block_on   BEFORE backup/migrations/swap, probe-proven
#   ... block stays through migrations, swap, final health ...
#   write_block_off  ONLY after final health success
#   rollback: block stays through restore + previous-build health,
#             lifted only once the stable version is healthy;
#             an unhealthy rollback keeps the block.
# Every toggle is nginx -t gated: a failed test restores the
# previous snippet byte-for-byte and never reloads a bad config.
# INV-P5-WRITE-BLOCK-TTL-OFFLINE-QUEUE: the installed flag carries
# a TTL expiry (max 600s) that nginx checks against $msec on every
# request; an expired flag is ignored automatically, so a deploy
# killed with SIGKILL, a dropped SSH session or a reboot resumes
# writes + login within the TTL with nobody lifting anything. A
# living deploy renews the flag under the same per-deploy token
# (write_block_start_renewer); the renewer stops the moment the
# deploy process dies, so renewal can never outlive the deploy.
# Env overrides exist for the spec harness only; production uses
# the defaults.
ZS_WRITE_BLOCK_SNIPPET="${ZS_WRITE_BLOCK_SNIPPET:-/etc/nginx/snippets/zs-write-block.conf}"
ZS_NGINX_SITE_CONF="${ZS_NGINX_SITE_CONF:-/etc/nginx/sites-available/zsystemai-subdomains}"
ZS_NGINX_SITE_ENABLED_CONF="${ZS_NGINX_SITE_ENABLED_CONF:-/etc/nginx/sites-enabled/zsystemai-subdomains}"
ZS_NGINX_SITES_ENABLED_DIR="${ZS_NGINX_SITES_ENABLED_DIR:-/etc/nginx/sites-enabled}"
ZS_NGINX_SITES_AVAILABLE_DIR="${ZS_NGINX_SITES_AVAILABLE_DIR:-/etc/nginx/sites-available}"
ZS_WRITE_BLOCK_SOURCE="${ZS_WRITE_BLOCK_SOURCE:-}"
ZS_SUDO="${ZS_SUDO-sudo}"
ZS_WRITE_BLOCK_PROBE_HOST="${ZS_WRITE_BLOCK_PROBE_HOST:-app.zsystemai.com}"
# Probe poll budget: 16 attempts 2s apart spans ~30s, long
# enough for a graceful nginx reload to drain old workers.
ZS_WRITE_BLOCK_PROBE_ATTEMPTS="${ZS_WRITE_BLOCK_PROBE_ATTEMPTS:-16}"
ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS="${ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS:-2}"
# Flag TTL: 600s (10min) is the hard ceiling, whatever the env
# says; a shorter TTL is honoured (spec harness), a longer or
# invalid one clamps back to the ceiling.
ZS_WRITE_BLOCK_TTL_SECONDS="${ZS_WRITE_BLOCK_TTL_SECONDS:-600}"
ZS_WRITE_BLOCK_RENEW_INTERVAL_SECONDS="${ZS_WRITE_BLOCK_RENEW_INTERVAL_SECONDS:-120}"
ZS_WRITE_BLOCK_RENEWER_LOG="${ZS_WRITE_BLOCK_RENEWER_LOG:-/tmp/zs-write-block-renewer.log}"
WRITE_BLOCK_TOKEN=""
WRITE_BLOCK_EXPIRES_EPOCH=""
WRITE_BLOCK_RENEWER_PID=""

write_block_ttl_seconds() {
  local ttl="$ZS_WRITE_BLOCK_TTL_SECONDS"
  case "$ttl" in ''|*[!0-9]*) ttl=600 ;; esac
  if [ "$ttl" -lt 1 ] || [ "$ttl" -gt 600 ]; then ttl=600; fi
  printf '%s' "$ttl"
}

write_block_expiry_regex() {
  # $1 = expiry epoch seconds. Prints an anchored regex matching
  # every nginx $msec value ("<epoch>.<millis>", fixed 10-digit
  # epoch until 2286) at or after the expiry. nginx `if` has no
  # numeric comparison, so the >= test is compiled digit by digit:
  # one alternative per position where a larger digit wins, plus
  # the exact expiry second (any fraction of it is already past).
  # No braces and no backslashes, so the pattern survives both the
  # nginx config parser (quoted) and the sed render below.
  local epoch="$1" i digit prefix higher rest alternative="" pattern=""
  while [ "${#epoch}" -lt 10 ]; do epoch="0$epoch"; done
  i=0
  while [ "$i" -lt 10 ]; do
    digit=$(printf '%s' "$epoch" | cut -c $((i + 1)))
    if [ "$digit" -lt 9 ]; then
      prefix=$(printf '%s' "$epoch" | cut -c 1-"$i" 2>/dev/null || true)
      if [ "$i" -eq 0 ]; then prefix=""; fi
      if [ "$digit" -eq 8 ]; then higher="9"; else higher="[$((digit + 1))-9]"; fi
      rest=""
      local j=$((i + 1))
      while [ "$j" -lt 10 ]; do rest="${rest}[0-9]"; j=$((j + 1)); done
      alternative="${prefix}${higher}${rest}"
      if [ -n "$pattern" ]; then pattern="${pattern}|${alternative}"; else pattern="$alternative"; fi
    fi
    i=$((i + 1))
  done
  printf '^(%s|%s)([.][0-9]+)?$' "$pattern" "$epoch"
}

write_block_render_on() {
  # $1 = token (empty mints a fresh per-deploy token), $2 = output
  # file. Renders the source snippet with expiry/token/regex
  # substituted and records WRITE_BLOCK_TOKEN /
  # WRITE_BLOCK_EXPIRES_EPOCH in the CALLER's shell (never call
  # this in a command substitution, or the globals are lost).
  # Fails when the source lacks a placeholder: an unrendered flag
  # would never expire, which is exactly the hang being removed.
  local token="$1" out="$2" ttl now expires regex
  ttl=$(write_block_ttl_seconds)
  now=$(date +%s) || return 1
  expires=$((now + ttl))
  if [ -z "$token" ]; then token="${now}-$$-${RANDOM:-0}"; fi
  regex=$(write_block_expiry_regex "$expires") || return 1
  sed \
    -e "s#__ZS_WRITE_BLOCK_EXPIRES_EPOCH__#${expires}#g" \
    -e "s#__ZS_WRITE_BLOCK_TOKEN__#${token}#g" \
    -e "s#__ZS_WRITE_BLOCK_EXPIRED_REGEX__#${regex}#g" \
    "$ZS_WRITE_BLOCK_SOURCE" > "$out" || return 1
  if grep -q '__ZS_WRITE_BLOCK_' "$out"; then
    echo "::error::write-block source $ZS_WRITE_BLOCK_SOURCE still carries an unrendered TTL placeholder; refusing to install a flag that cannot expire" >&2
    return 1
  fi
  WRITE_BLOCK_TOKEN="$token"
  WRITE_BLOCK_EXPIRES_EPOCH="$expires"
  return 0
}

write_block_is_on() {
  $ZS_SUDO grep -q 'return 503' "$ZS_WRITE_BLOCK_SNIPPET" 2>/dev/null
}

write_block_current_token() {
  $ZS_SUDO sed -n 's/^# zs-write-block-token: //p' "$ZS_WRITE_BLOCK_SNIPPET" 2>/dev/null | head -n 1
}

write_block_current_expiry() {
  $ZS_SUDO sed -n 's/^# zs-write-block-expires: //p' "$ZS_WRITE_BLOCK_SNIPPET" 2>/dev/null | head -n 1
}

write_block_stop_renewer() {
  # Always returns 0: it runs inside the deploy exit trap, where a
  # failure must not abort the rollback/lift that follows.
  if [ -n "$WRITE_BLOCK_RENEWER_PID" ]; then
    kill "$WRITE_BLOCK_RENEWER_PID" 2>/dev/null || true
    wait "$WRITE_BLOCK_RENEWER_PID" 2>/dev/null || true
    WRITE_BLOCK_RENEWER_PID=""
  fi
  return 0
}

write_block_start_renewer() {
  # $1 = deploy process pid to watch. Renews the flag (same token,
  # fresh TTL) every interval while BOTH the deploy process lives
  # and the installed flag still carries this deploy's token. The
  # moment either stops being true the renewer exits without
  # touching the flag: a SIGKILLed deploy therefore leaves a flag
  # that expires within one TTL, and a lifted/replaced flag is
  # never resurrected. Output goes to a log file with stdin closed
  # so the renewer never holds the deploy SSH channel open.
  local parent_pid="$1" token="$WRITE_BLOCK_TOKEN" interval ttl max_interval
  ttl=$(write_block_ttl_seconds)
  interval="$ZS_WRITE_BLOCK_RENEW_INTERVAL_SECONDS"
  case "$interval" in ''|*[!0-9]*) interval=120 ;; esac
  if [ "$interval" -lt 1 ]; then interval=120; fi
  max_interval=$((ttl / 3))
  if [ "$max_interval" -ge 1 ] && [ "$interval" -gt "$max_interval" ]; then
    interval="$max_interval"
  fi
  write_block_stop_renewer
  (
    sleep_pid=""
    trap 'kill "$sleep_pid" 2>/dev/null; exit 0' TERM INT
    elapsed=0
    while kill -0 "$parent_pid" 2>/dev/null; do
      sleep 1 &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || true
      elapsed=$((elapsed + 1))
      if [ "$elapsed" -ge "$interval" ]; then
        elapsed=0
        kill -0 "$parent_pid" 2>/dev/null || exit 0
        current=$(write_block_current_token || true)
        [ "$current" = "$token" ] || exit 0
        if write_block_set on "$token"; then
          echo "write-block renewed (token $token, expires $WRITE_BLOCK_EXPIRES_EPOCH)"
        else
          echo "::warning::write-block renewal failed; the flag still expires at its current TTL" >&2
        fi
      fi
    done
  ) >> "$ZS_WRITE_BLOCK_RENEWER_LOG" 2>&1 < /dev/null &
  WRITE_BLOCK_RENEWER_PID=$!
  disown "$WRITE_BLOCK_RENEWER_PID" 2>/dev/null || true
  echo "write-block renewer started (pid $WRITE_BLOCK_RENEWER_PID, every ${interval}s, TTL ${ttl}s, expires $WRITE_BLOCK_EXPIRES_EPOCH)"
  return 0
}

write_block_ensure_snippet() {
  # The site config includes the snippet unconditionally, so the
  # file must exist (empty = inert) before any nginx -t.
  if [ ! -f "$ZS_WRITE_BLOCK_SNIPPET" ]; then
    $ZS_SUDO mkdir -p "$(dirname "$ZS_WRITE_BLOCK_SNIPPET")" || return 1
    printf '# zs write-block: off\n' | $ZS_SUDO tee "$ZS_WRITE_BLOCK_SNIPPET" > /dev/null || return 1
  fi
  return 0
}

write_block_dump_nginx_context() {
  # Diagnosis only, best-effort, never changes the verdict: when
  # the probe fails the log must show which file/block nginx
  # actually loaded for the probe host, or the next repair is
  # another guess. Only structural lines are printed (file
  # headers, listen, server_name, include) - no cert paths, no
  # upstream credentials, nothing secret-bearing.
  echo "write-block diagnosis: nginx -T structural lines (configuration file / listen / server_name / include):" >&2
  $ZS_SUDO nginx -T 2>&1 \
    | grep -E '# configuration file|^[[:space:]]*(listen|server_name|include)[[:space:]]' \
    | head -n 200 >&2 || true
  echo "write-block diagnosis: end of nginx -T structural lines" >&2
  return 0
}

write_block_file_qualifies() {
  # $1 = candidate site file. Qualifies when it names the probe
  # host in a server_name, or when it proxies /api (a default
  # server block in another file can be the block actually
  # answering app.<host> while the named file is never loaded
  # for it, or a duplicate server_name in an earlier-loaded
  # file wins - Deploy 51212544461, probe reached the backend
  # JSON 404 after the named files were already normalized).
  local candidate="$1" host_re suffix_re
  # A directive may share its line with the opening brace or a
  # preceding directive (location /api/ { proxy_pass ...; }),
  # so anchoring on line start alone misses one-line blocks.
  local directive_re='(^[[:space:]]*|[{;][[:space:]]*)'
  host_re=$(printf '%s' "$ZS_WRITE_BLOCK_PROBE_HOST" | sed 's/\./\\./g') || return 1
  if $ZS_SUDO grep -qE "${directive_re}server_name[^;]*[[:space:]]${host_re}[[:space:];]" "$candidate" 2>/dev/null; then
    return 0
  fi
  # A wildcard server_name for the probe host's parent domain
  # also matches the probe host.
  case "$ZS_WRITE_BLOCK_PROBE_HOST" in
    *.*)
      suffix_re=$(printf '%s' "${ZS_WRITE_BLOCK_PROBE_HOST#*.}" | sed 's/\./\\./g') || return 1
      if $ZS_SUDO grep -qE "${directive_re}server_name[^;]*[[:space:]](\*\.|\.)${suffix_re}[[:space:];]" "$candidate" 2>/dev/null; then
        return 0
      fi
      ;;
  esac
  if $ZS_SUDO grep -qE "${directive_re}location[[:space:]]+([=~^*]+[[:space:]]+)?[^[:space:]{]*/api([/[:space:]{]|\$)" "$candidate" 2>/dev/null \
     && $ZS_SUDO grep -qE "${directive_re}proxy_pass[[:space:]]" "$candidate" 2>/dev/null; then
    return 0
  fi
  return 1
}

write_block_restore_changed() {
  # $1 = space-separated target:backup pairs. Restores every
  # changed file byte-for-byte from its /tmp backup, then drops
  # the backups. Backups never live beside the site file: a
  # *.zs-write-block-prev inside sites-enabled is itself loaded
  # by nginx as a duplicate site (include sites-enabled/*).
  local pair
  for pair in $1; do
    $ZS_SUDO cp "${pair#*:}" "${pair%%:*}" || true
    rm -f "${pair#*:}" || true
  done
  return 0
}

write_block_install_include() {
  # Normalize the snippet include in EVERY live site file that
  # can serve the app: all of sites-enabled/* and
  # sites-available/* naming the probe host or proxying /api,
  # plus the two historically named zsystemai-subdomains files.
  # Editing only the named files proved insufficient twice:
  # the app block can live in a differently-named file, be a
  # distinct sites-enabled copy, or lose to a duplicate
  # server_name / default block in an earlier-loaded file
  # (Deploys 51205853823, 51212544461 - probe got the backend
  # 404 both times). Exactly one include per server block,
  # immediately after its server_name line (the only anchor
  # that is always server-level; a security-headers anchor can
  # sit inside a location, where nested locations keep
  # nginx -t green while /api/ writes stay open). A qualifying
  # block with no server_name (default block) anchors on its
  # server { line instead. Every run strips existing
  # include lines and re-inserts them, so a wrong placement
  # never becomes permanent. Stale *.zs-write-block-prev
  # siblings left by the old in-place backup are removed:
  # inside sites-enabled nginx loads them as duplicate sites.
  # Backups first (in /tmp); nginx -t gates the reload; any
  # failure restores every touched file byte-for-byte.
  write_block_ensure_snippet || return 1
  local targets="" changed_pairs="" candidate existing duplicate
  local target normalized backup pair needs_reload=0
  local server_blocks include_count expected
  # Discovery: enabled first (what nginx serves), then
  # available, then the named files unconditionally.
  for candidate in "$ZS_NGINX_SITES_ENABLED_DIR"/* "$ZS_NGINX_SITES_AVAILABLE_DIR"/* \
                   "$ZS_NGINX_SITE_ENABLED_CONF" "$ZS_NGINX_SITE_CONF"; do
    [ -n "$candidate" ] || continue
    case "$candidate" in *.zs-write-block-prev) continue ;; esac
    $ZS_SUDO test -f "$candidate" || continue
    duplicate=0
    for existing in $targets; do
      if [ "$candidate" = "$existing" ] || $ZS_SUDO test "$candidate" -ef "$existing"; then
        duplicate=1
        break
      fi
    done
    [ "$duplicate" = "0" ] || continue
    if [ "$candidate" != "$ZS_NGINX_SITE_CONF" ] \
       && [ "$candidate" != "$ZS_NGINX_SITE_ENABLED_CONF" ] \
       && ! write_block_file_qualifies "$candidate"; then
      continue
    fi
    targets="$targets $candidate"
  done
  if [ -z "$targets" ]; then
    echo "::error::write-block: no nginx site file found naming $ZS_WRITE_BLOCK_PROBE_HOST or proxying /api in $ZS_NGINX_SITES_ENABLED_DIR / $ZS_NGINX_SITES_AVAILABLE_DIR" >&2
    write_block_dump_nginx_context
    return 1
  fi
  echo "write-block include targets:$targets"
  # Remove stale in-place backups of the targets before editing:
  # they are our own artifact, and inside sites-enabled nginx
  # loads them as duplicate server blocks.
  for candidate in "$ZS_NGINX_SITES_ENABLED_DIR"/*.zs-write-block-prev \
                   "$ZS_NGINX_SITES_AVAILABLE_DIR"/*.zs-write-block-prev; do
    $ZS_SUDO test -f "$candidate" || continue
    echo "write-block: removing stale backup $candidate (nginx would load it as a duplicate site)"
    $ZS_SUDO rm -f "$candidate" || return 1
    needs_reload=1
  done
  for target in $targets; do
    if $ZS_SUDO test -f "$target.zs-write-block-prev"; then
      echo "write-block: removing stale backup $target.zs-write-block-prev (nginx would load it as a duplicate site)"
      $ZS_SUDO rm -f "$target.zs-write-block-prev" || return 1
      needs_reload=1
    fi
  done
  for target in $targets; do
    normalized=$(mktemp /tmp/zs-write-block-site-XXXXXX) || {
      write_block_restore_changed "$changed_pairs"
      return 1
    }
    server_blocks=$($ZS_SUDO grep -cE '^[[:space:]]*server[[:space:]]*\{' "$target" 2>/dev/null || true)
    if [ "${server_blocks:-0}" -eq 0 ] 2>/dev/null; then
      echo "::error::write-block: $target has no server block anchor; refusing to edit it" >&2
      rm -f "$normalized"
      write_block_restore_changed "$changed_pairs"
      return 1
    fi
    expected="$server_blocks"
    # Buffer each server block and re-emit it with exactly one
    # include: after the server_name statement when the block
    # has one (even wrapped over lines), otherwise right after
    # its server { line - a mixed file can hold a nameless
    # default block beside named ones, and the default block
    # may be the one answering the probe host. Brace counting
    # is safe here because the include-count check below and
    # the nginx -t gate refuse any file it misreads.
    if ! $ZS_SUDO awk '
      /include \/etc\/nginx\/snippets\/zs-write-block\.conf;/ {
        if ($0 ~ /^[[:space:]]*include \/etc\/nginx\/snippets\/zs-write-block\.conf;[[:space:]]*$/) next
        sub(/[[:space:]]*include \/etc\/nginx\/snippets\/zs-write-block\.conf;/, "")
      }
      !in_server && /^[[:space:]]*server[[:space:]]*\{/ { in_server = 1; depth = 0; n = 0; has_name = 0 }
      in_server {
        buf[++n] = $0
        if ($0 ~ /^[[:space:]]*server_name[[:space:]]/) has_name = 1
        tmp = $0; opens = gsub(/\{/, "{", tmp)
        tmp = $0; closes = gsub(/\}/, "}", tmp)
        depth += opens - closes
        if (depth <= 0) {
          if (n == 1) {
            line = buf[1]
            sub(/server[[:space:]]*\{/, "server { include /etc/nginx/snippets/zs-write-block.conf;", line)
            print line
          } else {
            inserted = 0; name_pending = 0
            for (i = 1; i <= n; i++) {
              print buf[i]
              if (inserted) continue
              if (!has_name && i == 1) {
                print "    include /etc/nginx/snippets/zs-write-block.conf;"; inserted = 1
              } else if (buf[i] ~ /^[[:space:]]*server_name[[:space:]]/) {
                if (buf[i] ~ /;/) {
                  print "    include /etc/nginx/snippets/zs-write-block.conf;"; inserted = 1
                } else {
                  name_pending = 1
                }
              } else if (name_pending && buf[i] ~ /;/) {
                print "    include /etc/nginx/snippets/zs-write-block.conf;"; inserted = 1
              }
            }
          }
          in_server = 0; n = 0
        }
        next
      }
      { print }
      END { if (in_server) { for (i = 1; i <= n; i++) print buf[i] } }
    ' "$target" > "$normalized"; then
      rm -f "$normalized"
      write_block_restore_changed "$changed_pairs"
      return 1
    fi
    # One include per anchor, or the anchor assumption is wrong
    # for this file: refuse instead of guessing.
    include_count=$(grep -c 'include /etc/nginx/snippets/zs-write-block.conf;' "$normalized" || true)
    if [ "${include_count:-0}" != "$expected" ]; then
      echo "::error::write-block include count ($include_count) does not match server blocks ($expected) in $target; refusing to edit it" >&2
      rm -f "$normalized"
      write_block_restore_changed "$changed_pairs"
      return 1
    fi
    if $ZS_SUDO cmp -s "$normalized" "$target"; then
      rm -f "$normalized"
      continue
    fi
    backup=$(mktemp /tmp/zs-write-block-backup-XXXXXX) || {
      rm -f "$normalized"
      write_block_restore_changed "$changed_pairs"
      return 1
    }
    if ! $ZS_SUDO cp "$target" "$backup" || ! $ZS_SUDO cp "$normalized" "$target"; then
      rm -f "$normalized" "$backup"
      write_block_restore_changed "$changed_pairs"
      return 1
    fi
    rm -f "$normalized"
    changed_pairs="$changed_pairs $target:$backup"
    needs_reload=1
  done
  if [ "$needs_reload" = "0" ]; then
    return 0
  fi
  if ! $ZS_SUDO nginx -t > /dev/null 2>&1 || ! $ZS_SUDO systemctl reload nginx; then
    echo "::error::write-block include failed nginx -t/reload; restoring previous site config" >&2
    write_block_restore_changed "$changed_pairs"
    $ZS_SUDO nginx -t > /dev/null 2>&1 && $ZS_SUDO systemctl reload nginx || true
    write_block_dump_nginx_context
    return 1
  fi
  for pair in $changed_pairs; do
    rm -f "${pair#*:}" || true
  done
  echo "write-block include installed in live nginx site config"
  return 0
}

write_block_set() {
  # $1 = on|off, $2 = token to keep on renewal (on only; empty
  # mints a fresh per-deploy token). Installs the TTL-rendered
  # blocked snippet (on) or an inert comment (off), nginx -t gates
  # the reload, and a failed test/reload restores the previous
  # snippet byte-for-byte (a failed renewal therefore keeps the
  # previous expiry, never a half-written flag).
  local mode="$1" token="${2:-}" previous rendered=""
  write_block_ensure_snippet || return 1
  previous=$(mktemp /tmp/zs-write-block-prev-XXXXXX) || return 1
  $ZS_SUDO cp "$ZS_WRITE_BLOCK_SNIPPET" "$previous" || { rm -f "$previous"; return 1; }
  if [ "$mode" = "on" ]; then
    if [ -z "$ZS_WRITE_BLOCK_SOURCE" ] || [ ! -f "$ZS_WRITE_BLOCK_SOURCE" ]; then
      echo "::error::write-block source snippet missing: $ZS_WRITE_BLOCK_SOURCE" >&2
      rm -f "$previous"
      return 1
    fi
    rendered=$(mktemp /tmp/zs-write-block-rendered-XXXXXX) || { rm -f "$previous"; return 1; }
    if ! write_block_render_on "$token" "$rendered"; then
      rm -f "$previous" "$rendered"
      return 1
    fi
    $ZS_SUDO cp "$rendered" "$ZS_WRITE_BLOCK_SNIPPET" || { rm -f "$previous" "$rendered"; return 1; }
    rm -f "$rendered"
  else
    printf '# zs write-block: off\n' | $ZS_SUDO tee "$ZS_WRITE_BLOCK_SNIPPET" > /dev/null || {
      rm -f "$previous"
      return 1
    }
  fi
  if ! $ZS_SUDO nginx -t > /dev/null 2>&1 || ! $ZS_SUDO systemctl reload nginx; then
    echo "::error::write-block $mode failed nginx -t/reload; restoring previous snippet" >&2
    $ZS_SUDO cp "$previous" "$ZS_WRITE_BLOCK_SNIPPET" || true
    $ZS_SUDO nginx -t > /dev/null 2>&1 && $ZS_SUDO systemctl reload nginx || true
    rm -f "$previous"
    return 1
  fi
  rm -f "$previous"
  if [ "$mode" = "on" ]; then
    echo "write-block on (nginx reloaded, TTL flag expires $WRITE_BLOCK_EXPIRES_EPOCH)"
  else
    WRITE_BLOCK_TOKEN=""
    WRITE_BLOCK_EXPIRES_EPOCH=""
    echo "write-block off (nginx reloaded)"
  fi
  return 0
}

write_block_probe() {
  # $1 = blocked|open. A write probe must see 503 + Retry-After
  # while blocked and anything-but-that once open; the health
  # path must never see the maintenance 503. The probe polls
  # for up to ~30s (every 2s) instead of judging the first
  # response: systemctl reload is graceful, so an old nginx
  # worker can still serve the pre-reload config for a while
  # after the reload returns - Deploy 51220706959 proved the
  # include present at server level in the app block, the
  # snippet installed and the reload ok, yet the single probe
  # POST immediately after reload got the backend 404 from a
  # draining worker. Only a probe still wrong after the whole
  # poll budget fails, and then it dumps the nginx -T
  # structural context to the log so the serving file/block
  # is named in the same run (fail-closed, unchanged).
  local expect="$1" headers="" status="" attempt=1
  local attempts="$ZS_WRITE_BLOCK_PROBE_ATTEMPTS"
  local interval="$ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS"
  case "$attempts" in ''|*[!0-9]*) attempts=16 ;; esac
  case "$interval" in ''|*[!0-9]*) interval=2 ;; esac
  [ "$attempts" -ge 1 ] || attempts=1
  while [ "$attempt" -le "$attempts" ]; do
    # Header lines arrive CRLF-terminated; strip CR first or
    # the status field reads "503<CR>" and never equals 503.
    headers=$(curl -sk --max-time 10 --resolve "$ZS_WRITE_BLOCK_PROBE_HOST:443:127.0.0.1" \
      -o /dev/null -D - -X POST "https://$ZS_WRITE_BLOCK_PROBE_HOST/api/__zs_write_block_probe__" 2>/dev/null | tr -d '\r' || true)
    status=$(printf '%s\n' "$headers" | awk 'NR==1 { print $2 }')
    if [ "$expect" = "blocked" ]; then
      if [ "$status" = "503" ] && printf '%s\n' "$headers" | grep -qi '^Retry-After:'; then
        # Block proven on a current worker; only now check the
        # health exemption (an old worker would not 503 it
        # either way, so this check cannot run first).
        local health_status
        health_status=$(curl -sk --max-time 10 --resolve "$ZS_WRITE_BLOCK_PROBE_HOST:443:127.0.0.1" \
          -o /dev/null -w '%{http_code}' -X POST "https://$ZS_WRITE_BLOCK_PROBE_HOST/api/health/live" 2>/dev/null || true)
        if [ "$health_status" = "503" ]; then
          echo "::error::write-block must exempt /api/health/live, probe got 503" >&2
          write_block_dump_nginx_context
          return 1
        fi
        echo "write-block probe: writes 503 + Retry-After, health exempt (attempt $attempt/$attempts)"
        return 0
      fi
    elif [ "$status" != "503" ] || ! printf '%s\n' "$headers" | grep -qi '^Retry-After:'; then
      echo "write-block probe: writes open (status=${status:-none}, attempt $attempt/$attempts)"
      return 0
    fi
    if [ "$attempt" -lt "$attempts" ]; then
      echo "write-block probe: expected $expect, got status=${status:-none} (attempt $attempt/$attempts); nginx reload may still be draining old workers, retrying in ${interval}s"
      sleep "$interval" || true
    fi
    attempt=$((attempt + 1))
  done
  if [ "$expect" = "blocked" ]; then
    echo "::error::write-block probe expected 503 + Retry-After after $attempts attempts, got status=${status:-none}; response head: $(printf '%s' "$headers" | head -5 | tr '\n' ' ')" >&2
  else
    echo "::error::write-block probe expected open writes after $attempts attempts, still 503 + Retry-After" >&2
  fi
  write_block_dump_nginx_context
  return 1
}

write_block_on() {
  write_block_install_include || return 1
  write_block_set on || return 1
  if ! write_block_probe blocked; then
    # Never migrate under an unproven block: lift what we set and
    # let the caller abort with the previous build still serving.
    write_block_set off || true
    return 1
  fi
  return 0
}

write_block_off() {
  write_block_set off || return 1
  write_block_probe open || return 1
  return 0
}
