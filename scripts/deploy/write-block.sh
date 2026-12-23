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
# Env overrides exist for the spec harness only; production uses
# the defaults.
ZS_WRITE_BLOCK_SNIPPET="${ZS_WRITE_BLOCK_SNIPPET:-/etc/nginx/snippets/zs-write-block.conf}"
ZS_NGINX_SITE_CONF="${ZS_NGINX_SITE_CONF:-/etc/nginx/sites-available/zsystemai-subdomains}"
ZS_NGINX_SITE_ENABLED_CONF="${ZS_NGINX_SITE_ENABLED_CONF:-/etc/nginx/sites-enabled/zsystemai-subdomains}"
ZS_WRITE_BLOCK_SOURCE="${ZS_WRITE_BLOCK_SOURCE:-}"
ZS_SUDO="${ZS_SUDO-sudo}"
ZS_WRITE_BLOCK_PROBE_HOST="${ZS_WRITE_BLOCK_PROBE_HOST:-app.zsystemai.com}"

write_block_ensure_snippet() {
  # The site config includes the snippet unconditionally, so the
  # file must exist (empty = inert) before any nginx -t.
  if [ ! -f "$ZS_WRITE_BLOCK_SNIPPET" ]; then
    $ZS_SUDO mkdir -p "$(dirname "$ZS_WRITE_BLOCK_SNIPPET")" || return 1
    printf '# zs write-block: off\n' | $ZS_SUDO tee "$ZS_WRITE_BLOCK_SNIPPET" > /dev/null || return 1
  fi
  return 0
}

write_block_install_include() {
  # Normalize the snippet include in the live site config:
  # exactly one include per server block, immediately after its
  # server_name line. server_name is the only anchor that is
  # always server-level. The previous anchor (a four-space
  # security-headers include) could match a location-level
  # include in the live file, or miss the app server block
  # entirely; the snippet then sat inside a location (nested
  # locations are legal, so nginx -t passed) or in another
  # server block, /api/ writes stayed open, and the probe got
  # the backend 404 (Deploy 51205853823). A grep-anywhere early
  # return also made that wrong placement permanent, so every
  # run strips existing include lines and re-inserts them.
  # A sites-enabled regular file distinct from sites-available
  # is normalized too: editing only sites-available changes
  # nothing nginx serves when the enabled entry is a copy.
  # Backups first; nginx -t gates the reload; any failure
  # restores every touched file byte-for-byte.
  write_block_ensure_snippet || return 1
  local targets="" changed_targets="" target normalized backup
  for target in "$ZS_NGINX_SITE_CONF" "$ZS_NGINX_SITE_ENABLED_CONF"; do
    [ -n "$target" ] && [ -f "$target" ] || continue
    case " $targets " in *" $target "*) continue ;; esac
    # Skip the enabled entry when it is the same file (symlink).
    if [ -n "$targets" ] && [ "$target" -ef "$ZS_NGINX_SITE_CONF" ]; then
      continue
    fi
    targets="$targets $target"
  done
  if [ -z "$targets" ]; then
    echo "::error::write-block site config not found: $ZS_NGINX_SITE_CONF (enabled: $ZS_NGINX_SITE_ENABLED_CONF)" >&2
    return 1
  fi
  for target in $targets; do
    normalized=$(mktemp /tmp/zs-write-block-site-XXXXXX) || return 1
    if ! $ZS_SUDO sed \
        -e '/include \/etc\/nginx\/snippets\/zs-write-block\.conf;/d' \
        -e 's|^\([[:space:]]*server_name[[:space:]][^;]*;\)|\1\n    include /etc/nginx/snippets/zs-write-block.conf;|' \
        "$target" > "$normalized"; then
      rm -f "$normalized"
      for target in $changed_targets; do
        $ZS_SUDO cp "$target.zs-write-block-prev" "$target" || true
      done
      return 1
    fi
    # One include per server_name, or the anchor assumption is
    # wrong for this file: refuse instead of guessing.
    if [ "$(grep -c 'include /etc/nginx/snippets/zs-write-block.conf;' "$normalized")" \
         != "$(grep -cE '^[[:space:]]*server_name[[:space:]]' "$normalized")" ] \
       || ! grep -qE '^[[:space:]]*server_name[[:space:]]' "$normalized"; then
      echo "::error::write-block include count does not match server blocks in $target; refusing to edit it" >&2
      rm -f "$normalized"
      for target in $changed_targets; do
        $ZS_SUDO cp "$target.zs-write-block-prev" "$target" || true
      done
      return 1
    fi
    if $ZS_SUDO cmp -s "$normalized" "$target"; then
      rm -f "$normalized"
      continue
    fi
    backup="$target.zs-write-block-prev"
    if ! $ZS_SUDO cp "$target" "$backup" || ! $ZS_SUDO cp "$normalized" "$target"; then
      rm -f "$normalized"
      for target in $changed_targets; do
        $ZS_SUDO cp "$target.zs-write-block-prev" "$target" || true
      done
      return 1
    fi
    rm -f "$normalized"
    changed_targets="$changed_targets $target"
  done
  if [ -z "$changed_targets" ]; then
    return 0
  fi
  if ! $ZS_SUDO nginx -t > /dev/null 2>&1 || ! $ZS_SUDO systemctl reload nginx; then
    echo "::error::write-block include failed nginx -t/reload; restoring previous site config" >&2
    for target in $changed_targets; do
      $ZS_SUDO cp "$target.zs-write-block-prev" "$target" || true
    done
    $ZS_SUDO nginx -t > /dev/null 2>&1 && $ZS_SUDO systemctl reload nginx || true
    return 1
  fi
  echo "write-block include installed in live nginx site config"
  return 0
}

write_block_set() {
  # $1 = on|off. Copies the blocked snippet (on) or an inert
  # comment (off) into place, nginx -t gates the reload, and a
  # failed test/reload restores the previous snippet.
  local mode="$1" previous
  write_block_ensure_snippet || return 1
  previous=$(mktemp /tmp/zs-write-block-prev-XXXXXX) || return 1
  $ZS_SUDO cp "$ZS_WRITE_BLOCK_SNIPPET" "$previous" || { rm -f "$previous"; return 1; }
  if [ "$mode" = "on" ]; then
    if [ -z "$ZS_WRITE_BLOCK_SOURCE" ] || [ ! -f "$ZS_WRITE_BLOCK_SOURCE" ]; then
      echo "::error::write-block source snippet missing: $ZS_WRITE_BLOCK_SOURCE" >&2
      rm -f "$previous"
      return 1
    fi
    $ZS_SUDO cp "$ZS_WRITE_BLOCK_SOURCE" "$ZS_WRITE_BLOCK_SNIPPET" || { rm -f "$previous"; return 1; }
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
  echo "write-block $mode (nginx reloaded)"
  return 0
}

write_block_probe() {
  # $1 = blocked|open. A write probe must see 503 + Retry-After
  # while blocked and anything-but-that once open; the health
  # path must never see the maintenance 503.
  local expect="$1" headers status
  # Header lines arrive CRLF-terminated; strip CR first or the
  # status field reads "503<CR>" and never equals 503.
  headers=$(curl -sk --max-time 10 --resolve "$ZS_WRITE_BLOCK_PROBE_HOST:443:127.0.0.1" \
    -o /dev/null -D - -X POST "https://$ZS_WRITE_BLOCK_PROBE_HOST/api/__zs_write_block_probe__" 2>/dev/null | tr -d '\r' || true)
  status=$(printf '%s\n' "$headers" | awk 'NR==1 { print $2 }')
  if [ "$expect" = "blocked" ]; then
    if [ "$status" != "503" ] || ! printf '%s\n' "$headers" | grep -qi '^Retry-After:'; then
      echo "::error::write-block probe expected 503 + Retry-After, got status=${status:-none}; response head: $(printf '%s' "$headers" | head -5 | tr '\n' ' ')" >&2
      return 1
    fi
    local health_status
    health_status=$(curl -sk --max-time 10 --resolve "$ZS_WRITE_BLOCK_PROBE_HOST:443:127.0.0.1" \
      -o /dev/null -w '%{http_code}' -X POST "https://$ZS_WRITE_BLOCK_PROBE_HOST/api/health/live" 2>/dev/null || true)
    if [ "$health_status" = "503" ]; then
      echo "::error::write-block must exempt /api/health/live, probe got 503" >&2
      return 1
    fi
    echo "write-block probe: writes 503 + Retry-After, health exempt"
    return 0
  fi
  if [ "$status" = "503" ] && printf '%s\n' "$headers" | grep -qi '^Retry-After:'; then
    echo "::error::write-block probe expected open writes, still 503 + Retry-After" >&2
    return 1
  fi
  echo "write-block probe: writes open (status=${status:-none})"
  return 0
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
