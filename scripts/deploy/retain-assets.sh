#!/usr/bin/env bash
# Retain previous-build frontend assets (DEPLOY-14).
#
# A browser holding the old index.html (or a service worker)
# asks for hashed /assets/* files the new build no longer
# ships; without retention those are 404s. Before every
# frontend swap, in every path, assets present in the live
# dist but absent from the fresh dist are hard-linked across.
# A fresh file is NEVER overwritten.
#
# Retention is 3 days from the day a file LEFT the build,
# recorded in <dist>/.retained-assets ("<relpath> <epoch>"):
#   - first exit        -> epoch = now
#   - exited earlier    -> original epoch kept, never renewed
#   - back in the build -> manifest entry dropped
#   - older than 3 days -> not retained, entry dropped
# mtime is never used and never touched: a hard link shares
# the inode, so touching would renew every retained file on
# every deploy and nothing would ever expire. The manifest is
# always written as a brand-new file (tmp + mv), for the same
# inode reason. cp -n exit codes are never trusted; existence
# is checked explicitly before linking.

zs_retain_assets() {
  # $1 = source (live/outgoing) frontend dist
  # $2 = target (fresh/returning) frontend dist
  # $3 = now epoch (tests); default: current time
  local src="$1" dst="$2" now="${3:-$(date +%s)}"
  local max_age=$((3 * 86400))
  local src_manifest="$src/.retained-assets"
  local dst_manifest="$dst/.retained-assets"
  declare -A retired_at=() in_build=() kept=()
  local rel epoch file count=0 bytes=0 expired=0 size

  if [ ! -d "$dst" ]; then
    echo "::error::retain-assets: target dist $dst missing" >&2
    return 1
  fi
  mkdir -p "$dst/assets"

  if [ -f "$src_manifest" ]; then
    while read -r rel epoch; do
      case "$epoch" in ''|*[!0-9]*) continue ;; esac
      case "$rel" in assets/*) retired_at["$rel"]="$epoch" ;; esac
    done < "$src_manifest"
  fi

  # What the fresh build ships on its own (before retention):
  # a retired file that is back in the build leaves the manifest.
  if [ -d "$dst/assets" ]; then
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      in_build["${file#"$dst"/}"]=1
    done <<EOF
$(find "$dst/assets" -type f 2>/dev/null | sort)
EOF
  fi

  if [ -d "$src/assets" ]; then
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      rel="${file#"$src"/}"
      [ -n "${in_build[$rel]:-}" ] && continue
      epoch="${retired_at[$rel]:-$now}"
      if [ $((now - epoch)) -gt "$max_age" ]; then
        expired=$((expired + 1))
        continue
      fi
      mkdir -p "$dst/$(dirname "$rel")"
      if [ ! -e "$dst/$rel" ]; then
        if ! ln "$file" "$dst/$rel" 2>/dev/null; then
          # Cross-device fallback: copy, still never overwriting.
          cp -p "$file" "$dst/$rel" || return 1
        fi
      fi
      kept["$rel"]="$epoch"
      count=$((count + 1))
      size="$(stat -c%s "$dst/$rel" 2>/dev/null || echo 0)"
      bytes=$((bytes + size))
    done <<EOF
$(find "$src/assets" -type f 2>/dev/null | sort)
EOF
  fi

  local tmp
  tmp="$(mktemp "$dst/.retained-assets.XXXXXX")" || return 1
  {
    for rel in "${!kept[@]}"; do
      printf '%s %s\n' "$rel" "${kept[$rel]}"
    done
  } | sort > "$tmp" || { rm -f "$tmp"; return 1; }
  mv "$tmp" "$dst_manifest" || { rm -f "$tmp"; return 1; }

  echo "retain-assets: retained $count file(s), $bytes byte(s), expired $expired"
  return 0
}
