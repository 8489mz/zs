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
# The TARGET manifest counts too (rollback direction: the
# target is dist.prev, already holding retained files): a
# file recorded there keeps its original epoch and is never
# mistaken for part of the returning build, and an expired
# target-retained file is removed on its original schedule.
# mtime is never used and never touched: a hard link shares
# the inode, so touching would renew every retained file on
# every deploy and nothing would ever expire. The manifest is
# always written as a brand-new file (tmp + mv), for the same
# inode reason.
#
# Speed: retained files accumulate (+hundreds per deploy), so
# linking and sizing are batched - one find listing per dist,
# one cp -al --parents batch for every hard link, sizes from
# the listing. No per-file mkdir/dirname/ln/stat forks.

zs_retain_assets() {
  # $1 = source (live/outgoing) frontend dist
  # $2 = target (fresh/returning) frontend dist
  # $3 = now epoch (tests); default: current time
  local src="$1" dst="$2" now="${3:-$(date +%s)}"
  local max_age=$((3 * 86400))
  local src_manifest="$src/.retained-assets"
  local dst_manifest="$dst/.retained-assets"
  declare -A retired_at=() target_retired=() in_build=() dst_size=() kept=()
  local rel epoch size count=0 bytes=0 expired=0
  local -a to_link=() manifest_lines=()

  if [ ! -d "$dst" ]; then
    echo "::error::retain-assets: target dist $dst missing" >&2
    return 1
  fi
  mkdir -p "$dst/assets"

  local -a lines=()
  local line
  if [ -f "$src_manifest" ]; then
    mapfile -t lines < "$src_manifest"
    for line in "${lines[@]}"; do
      rel="${line% *}"; epoch="${line##* }"
      case "$epoch" in ''|*[!0-9]*) continue ;; esac
      case "$rel" in assets/*) retired_at["$rel"]="$epoch" ;; esac
    done
  fi
  if [ -f "$dst_manifest" ]; then
    mapfile -t lines < "$dst_manifest"
    for line in "${lines[@]}"; do
      rel="${line% *}"; epoch="${line##* }"
      case "$epoch" in ''|*[!0-9]*) continue ;; esac
      case "$rel" in assets/*) target_retired["$rel"]="$epoch" ;; esac
    done
  fi

  # What the target ships on its own (before retention). A
  # file recorded in the target manifest is retained history,
  # not build output, so it never counts as "back in build".
  mapfile -t lines < <(cd "$dst" && find assets -type f -printf '%p\t%s\n' 2>/dev/null)
  for line in "${lines[@]}"; do
    rel="${line%$'\t'*}"; size="${line##*$'\t'}"
    [ -n "$rel" ] || continue
    dst_size["$rel"]="$size"
    [ -n "${target_retired[$rel]:-}" ] || in_build["$rel"]=1
  done

  # Carry target-retained files that still exist: original
  # epoch kept; expired ones are removed on schedule.
  for rel in "${!target_retired[@]}"; do
    epoch="${target_retired[$rel]}"
    case "$rel" in *..*) continue ;; esac
    if [ $((now - epoch)) -gt "$max_age" ]; then
      expired=$((expired + 1))
      rm -f "$dst/$rel"
      unset 'dst_size[$rel]'
      continue
    fi
    [ -n "${dst_size[$rel]:-}" ] || continue
    kept["$rel"]="$epoch"
  done

  if [ -d "$src/assets" ]; then
    mapfile -t lines < <(cd "$src" && find assets -type f -printf '%p\t%s\n' 2>/dev/null)
    for line in "${lines[@]}"; do
      rel="${line%$'\t'*}"; size="${line##*$'\t'}"
      [ -n "$rel" ] || continue
      [ -n "${in_build[$rel]:-}" ] && continue
      epoch="${retired_at[$rel]:-$now}"
      # Earliest known exit wins: history never renews.
      if [ -n "${target_retired[$rel]:-}" ] && [ "${target_retired[$rel]}" -lt "$epoch" ]; then
        epoch="${target_retired[$rel]}"
      fi
      if [ $((now - epoch)) -gt "$max_age" ]; then
        expired=$((expired + 1))
        unset 'kept[$rel]'
        [ -n "${target_retired[$rel]:-}" ] && rm -f "$dst/$rel"
        continue
      fi
      kept["$rel"]="$epoch"
      if [ -z "${dst_size[$rel]:-}" ]; then
        to_link+=("$rel")
        dst_size["$rel"]="$size"
      fi
    done
  fi

  if [ "${#to_link[@]}" -gt 0 ]; then
    # One batched hard-link pass; -n never overwrites. The
    # batch exit code is not trusted: existence is verified
    # explicitly, with a batched copy fallback (cross-device).
    (cd "$src" && printf '%s\0' "${to_link[@]}" | xargs -0 cp -al -n --parents -t "$dst" 2>/dev/null) || true
    local -a missing=()
    for rel in "${to_link[@]}"; do
      [ -e "$dst/$rel" ] || missing+=("$rel")
    done
    if [ "${#missing[@]}" -gt 0 ]; then
      (cd "$src" && printf '%s\0' "${missing[@]}" | xargs -0 cp -a -n --parents -t "$dst" 2>/dev/null) || true
      for rel in "${missing[@]}"; do
        if [ ! -e "$dst/$rel" ]; then
          echo "::error::retain-assets: could not retain $rel" >&2
          return 1
        fi
      done
    fi
  fi

  # Count/size from the listings (hard link = same size).
  for rel in "${!kept[@]}"; do
    count=$((count + 1))
    bytes=$((bytes + ${dst_size[$rel]:-0}))
    manifest_lines+=("$rel ${kept[$rel]}")
  done

  local tmp
  tmp="$(mktemp "$dst/.retained-assets.XXXXXX")" || return 1
  if [ "${#manifest_lines[@]}" -gt 0 ]; then
    printf '%s\n' "${manifest_lines[@]}" | sort > "$tmp" || { rm -f "$tmp"; return 1; }
  else
    : > "$tmp"
  fi
  mv "$tmp" "$dst_manifest" || { rm -f "$tmp"; return 1; }

  echo "retain-assets: retained $count file(s), $bytes byte(s), expired $expired"
  return 0
}
