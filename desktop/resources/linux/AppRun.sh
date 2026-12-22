#!/bin/sh
set -eu

# AppImage runtime normally supplies APPDIR. Extraction also remains usable.
# Sandbox initialization belongs to Chromium; launcher failure never relaxes it.
if [ -z "${APPDIR:-}" ]; then
  APPDIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
fi
case "$APPDIR" in /*) ;; *) exit 1 ;; esac
if [ ! -d "$APPDIR" ] || [ ! -x "$APPDIR/meetspace-test" ]; then
  echo 'The MeetSpace AppImage payload is incomplete.' >&2
  exit 1
fi
# A read-only FUSE mount cannot supply a setuid helper on restricted Ubuntu.
# Leave the final decision to Chromium, including machines with a local policy.
restriction=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [ "${APPIMAGE:-}" != /opt/meetspace-desktop-image/MeetSpace.AppImage ] &&
   [ -r "$restriction" ] && enabled=$(/bin/cat "$restriction") && [ "$enabled" = 1 ]; then
  echo 'MeetSpace: если AppArmor блокирует запуск, используйте DEB или установку AppImage администратором по инструкции desktop/README.md.' >&2
fi
export APPDIR
export XDG_DATA_DIRS="$APPDIR/usr/share:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
export LD_LIBRARY_PATH="$APPDIR/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$APPDIR/meetspace-test" "$@"
