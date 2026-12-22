#!/bin/sh
# Starts as root only to make /data writable, whatever its owner, then runs as an ordinary user.
set -e
as_node() { setpriv --reuid=node --regid=node --init-groups --no-new-privs "$@"; }
if [ "$(id -u)" = 0 ]; then
  if [ "$(stat -c %U "$DATA_DIR")" != node ] || ! as_node test -w "$DATA_DIR"; then
    chown -Rh node:node "$DATA_DIR" || true
    as_node test -w "$DATA_DIR" || chmod -R u+rwX "$DATA_DIR" || true
  fi
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups --no-new-privs "$0" "$@"
fi
if ! [ -w "$DATA_DIR" ]; then
  echo "Cannot write to $DATA_DIR as user $(id -u). Give that user write access to the folder or volume mounted there."
  exit 1
fi
exec "$@"
