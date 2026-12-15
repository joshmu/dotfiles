#!/usr/bin/env bash
# swiftrun.sh <file.swift> [args...]: run a Swift script from a cached native
# binary instead of `swift <file>`, which compiles from source on every call
# (~0.3-1.7 s for the mic/webcam detectors vs ~30-80 ms compiled).
#
# The binary lives in ${SWIFTRUN_CACHE:-~/.cache/swiftrun}, named by the
# source path and a checksum of its content, so editing the .swift file (or
# restoring an older copy) is enough to pick up the change. Old binaries are
# never deleted here: another session may be about to exec one, and a failed
# exec would read as "not muted". They are a few hundred KB each.
# If swiftc is missing or the build fails, it falls back to `swift <file>`, so
# the script's exit code (what callers rely on) never depends on the cache.
set -u

src="${1:?usage: swiftrun.sh <file.swift> [args...]}"
shift
cache="${SWIFTRUN_CACHE:-$HOME/.cache/swiftrun}"
case "$src" in /*) abs="$src" ;; *) abs="$PWD/$src" ;; esac
abs="${abs%.swift}"
read -r sum _ < <(cksum "$src" 2>/dev/null)
[ -n "${sum:-}" ] || exec swift "$src" "$@"
bin="$cache/${abs//\//%}-$sum"

if [ ! -x "$bin" ]; then
  mkdir -p "$cache" 2>/dev/null
  tmp="$bin.$$.tmp"
  if swiftc -O -o "$tmp" "$src" >/dev/null 2>&1 && mv -f "$tmp" "$bin"; then
    :
  else
    trash "$tmp" >/dev/null 2>&1
    exec swift "$src" "$@"
  fi
fi
exec "$bin" "$@"
