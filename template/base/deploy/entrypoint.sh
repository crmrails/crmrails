#!/bin/sh
# The container's entrypoint (Dockerfile): the data folder on the volume belongs to the app's user, then the command runs
# as that user, never as root. Hosts mount volumes owned by root, so this runs as root first. Also for one-off commands:
#   sh /app/deploy/entrypoint.sh bun /app/deploy/backup.ts
set -e
cd "$(dirname "$0")/.."
DATA="${DATA_DIR:-/data}"
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA"
  find "$DATA" ! -user bun -exec chown bun:bun {} +
  exec setpriv --reuid=bun --regid=bun --init-groups "$@"
fi
exec "$@"
