#!/bin/sh
set -eu
APP_DIR="${APP_DIR:-/opt/vector-vdnh}"
cd "$APP_DIR"
node server.mjs --backup >/dev/null
find data/backups -type f -name '*.sqlite' -mtime +30 -delete
