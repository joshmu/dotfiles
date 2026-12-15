#!/usr/bin/env bash
# swiftrun.sh <file.swift> [args...]: run a Swift script from a cached native
# binary instead of `swift <file>`, which compiles from source on every call
# (~0.3-1.7 s for the mic/webcam detectors vs ~30-80 ms compiled).
#
# The binary lives in ${SWIFTRUN_CACHE:-~/.cache/swiftrun}, one per source
# path, and is rebuilt whenever the source is newer than it, so editing the
# .swift file is enough.
# If swiftc is missing or the build fails, it falls back to `swift <file>`, so
# the script's exit code (what callers rely on) never depends on the cache.
set -u

src="${1:?usage: swiftrun.sh <file.swift> [args...]}"
shift
cache="${SWIFTRUN_CACHE:-$HOME/.cache/swiftrun}"
case "$src" in /*) abs="$src" ;; *) abs="$PWD/$src" ;; esac
# One binary per source path, so two scripts with the same name never share one.
abs="${abs%.swift}"
bin="$cache/${abs//\//%}"

if [ ! -x "$bin" ] || [ "$src" -nt "$bin" ]; then
  mkdir -p "$cache"
  tmp="$bin.$$.tmp"
  if swiftc -O -o "$tmp" "$src" >/dev/null 2>&1; then
    mv -f "$tmp" "$bin"
  else
    trash "$tmp" >/dev/null 2>&1
    exec swift "$src" "$@"
  fi
fi
exec "$bin" "$@"
