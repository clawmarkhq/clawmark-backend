#!/usr/bin/env bash
# Starts (and creates, the first time) a local Postgres for development.
# Port 54330, data in ../.pgdata, no Docker needed. Needs Postgres 16 tools on PATH.
#   scripts/dev-db.sh          start
#   scripts/dev-db.sh stop
set -euo pipefail

DATA="${PGDATA_DIR:-$(cd "$(dirname "$0")/../.." && pwd)/.pgdata}"
PORT="${PGPORT_CLAWMARK:-54330}"

if [ "${1:-start}" = "stop" ]; then
  pg_ctl -D "$DATA" stop
  exit 0
fi

if [ ! -f "$DATA/PG_VERSION" ]; then
  initdb -D "$DATA" -U clawmark --auth=trust >/dev/null
fi
if ! pg_ctl -D "$DATA" status >/dev/null 2>&1; then
  pg_ctl -D "$DATA" -o "-p $PORT -k $DATA -c listen_addresses=localhost" -l "$DATA/server.log" start
fi
createdb -h localhost -p "$PORT" -U clawmark clawmark 2>/dev/null || true
echo "Postgres ready: postgres://clawmark@localhost:$PORT/clawmark"
