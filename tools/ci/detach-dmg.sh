#!/usr/bin/env bash
# Unmounts the disk image a macOS package smoke mounted (CI and Release workflows). For a moment
# after the smoke ran the editor from it, a process may still hold the volume ("Resource busy",
# as on the x86_64 leg of v0.0.11-rc.1): the detach is retried, then forced as the last resort -
# the volume is a read-only copy of the package, nothing on it can be lost.
#
# Resolves the backing whole-disk device (/dev/diskN) before detaching: on APFS disk images, a
# failed first attempt can unmount the mount point while leaving the container disk attached, so
# retrying the mount-point path would fail with "No such file or directory".
# Usage: tools/ci/detach-dmg.sh <mount point>
set -u
mount_point="$1"

resolve_backing_device() {
  local mp="$1"
  hdiutil info -plist 2>/dev/null | python3 -c '
import os, plistlib, re, sys
mp = sys.argv[1]
mp_real = os.path.realpath(mp)
raw = sys.stdin.buffer.read()
if not raw:
    sys.exit(0)
data = plistlib.loads(raw)
for img in data.get("images", []):
    entities = img.get("system-entities", [])
    matched = any(
        e.get("mount-point") in (mp, mp_real)
        or (e.get("mount-point") and os.path.realpath(e["mount-point"]) == mp_real)
        for e in entities
    )
    if matched:
        devs = [e["dev-entry"] for e in entities if e.get("dev-entry")]
        whole = [d for d in devs if re.fullmatch(r"/dev/disk\d+", d)]
        if whole:
            print(whole[0])
        elif devs:
            print(devs[0])
        break
' "$mp" 2>/dev/null || true
}

target="$(resolve_backing_device "$mount_point")"
if [ -z "$target" ]; then
  target="$mount_point"
fi

is_detached_device() {
  local dev="$1"
  case "$dev" in
    /dev/disk*) ;;
    *) return 1 ;;
  esac
  local plist
  plist="$(hdiutil info -plist 2>/dev/null)" || return 1
  printf '%s' "$plist" | python3 -c '
import plistlib, sys
dev = sys.argv[1]
data = plistlib.loads(sys.stdin.buffer.read())
for img in data.get("images", []):
    for e in img.get("system-entities", []):
        if e.get("dev-entry") == dev:
            sys.exit(1)
sys.exit(0)
' "$dev" 2>/dev/null
}

for attempt in 1 2 3 4 5; do
  if is_detached_device "$target"; then
    exit 0
  fi
  if out="$(hdiutil detach "$target" 2>&1)"; then
    [ -n "$out" ] && printf '%s\n' "$out"
    exit 0
  fi
  [ -n "$out" ] && printf '%s\n' "$out" >&2
  if is_detached_device "$target"; then
    exit 0
  fi
  if [[ "$out" =~ couldn\'t\ eject\ \"(disk[0-9]+)\" ]]; then
    target="/dev/${BASH_REMATCH[1]}"
  fi
  echo "detach-dmg: $target ($mount_point) is busy (attempt $attempt of 5), retrying in 3 s" >&2
  sleep 3
done

if is_detached_device "$target"; then
  exit 0
fi
if hdiutil detach -force "$target"; then
  exit 0
fi
is_detached_device "$target"
