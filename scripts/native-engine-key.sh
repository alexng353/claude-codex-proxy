#!/usr/bin/env bash
# Create or rotate the native-engine control key (NATIVE_ENGINE_KEY), one machine at a time.
#
#   scripts/native-engine-key.sh init   [FILE]   # publish only if FILE does not exist
#   scripts/native-engine-key.sh rotate [FILE]   # replace FILE atomically
#
# FILE defaults to ~/.config/native-engine/key.env. Its folder must be (or is created as) a
# 0700 directory owned by you, and the file is one 0600 line `NATIVE_ENGINE_KEY=<64 hex>`.
# The key is never in an argv and never printed: it goes from /dev/urandom through pipes to a
# private temporary file in the same folder. It is checked there, then published: by link(2) for
# init, which fails if any file exists, or by rename(2) for rotate. A failed generation publishes
# nothing. Both services read it only at start: after rotate, hand off the proxy slots and
# restart today-daemon.
set -euo pipefail
umask 077

mode=${1:-}
case $mode in init | rotate) ;; *) echo "usage: native-engine-key.sh init|rotate [FILE]" >&2; exit 2 ;; esac
file=${2:-$HOME/.config/native-engine/key.env}
dir=$(dirname -- "$file")

if [[ ! -e $dir && ! -L $dir ]]; then
  mkdir -p -- "$(dirname -- "$dir")"
  mkdir -m 700 -- "$dir"
fi
if [[ -L $dir || ! -d $dir || ! -O $dir || $(stat -c %a -- "$dir") != 700 ]]; then
  echo "native-engine-key: $dir must be a 0700 directory owned by you (not a symlink)" >&2
  exit 3
fi
if [[ -L $file || ( -e $file && ! -f $file ) ]]; then
  echo "native-engine-key: $file is a symlink or not a regular file" >&2
  exit 3
fi
if [[ $mode == init && -e $file ]]; then
  echo "native-engine-key: $file exists (use rotate)" >&2
  exit 4
fi

tmp=$(mktemp -- "$dir/.key.env.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
key=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
if [[ ! $key =~ ^[0-9a-f]{64}$ ]]; then
  echo "native-engine-key: key generation failed; nothing written" >&2
  exit 5
fi
printf 'NATIVE_ENGINE_KEY=%s\n' "$key" >"$tmp"
unset key
if [[ $(stat -c '%a %s' -- "$tmp") != "600 83" ]]; then
  echo "native-engine-key: temporary file has the wrong mode or size; nothing written" >&2
  exit 5
fi
sync -- "$tmp"
case $mode in
  init)
    if ! ln -- "$tmp" "$file" 2>/dev/null; then
      echo "native-engine-key: $file exists (use rotate)" >&2
      exit 4
    fi
    ;;
  rotate) mv -f -T -- "$tmp" "$file" ;;
esac
sync -- "$dir"
echo "native-engine-key: $mode wrote $file (0600, 83 bytes)"
