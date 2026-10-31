#!/bin/sh
# Claude Code writes transcripts with mode 0600, so on a Linux host only their owner can read them.
# Start as root, then drop to the uid/gid that owns the mounted folder (override with PUID/PGID).
set -eu

DATA_DIR=$(dirname "$METER_DB")
mkdir -p "$DATA_DIR"

if [ "$(id -u)" = "0" ]; then
  SRC=$(printf '%s' "$CLAUDE_PROJECTS_DIRS" | cut -d, -f1 | cut -d: -f1)
  RUN_UID=${PUID:-$(stat -c %u "$SRC" 2>/dev/null || echo 0)}
  RUN_GID=${PGID:-$(stat -c %g "$SRC" 2>/dev/null || echo 0)}
  if [ "$RUN_UID" != "0" ]; then
    chown -R "$RUN_UID:$RUN_GID" "$DATA_DIR"
    exec setpriv --reuid="$RUN_UID" --regid="$RUN_GID" --clear-groups "$@"
  fi
fi
exec "$@"
