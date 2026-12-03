#!/usr/bin/env bash
# Local PostgreSQL 16 for development and tests: initdb in .pgdata, start on port 54329, apply the
# Supabase stand-ins and every migration. Usage: pnpm db:local [reset]
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
PGBIN="${PGBIN:-$(dirname "$(command -v pg_ctl)")}"
DATA="$PWD/.pgdata"
PORT="${PGPORT:-54329}"
RUN_AS=()
if [ "$(id -u)" = "0" ]; then RUN_AS=(runuser -u postgres --); fi

if [ "${1:-}" = "reset" ] && [ -d "$DATA" ]; then
  "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$DATA" stop -m fast >/dev/null 2>&1 || true
  rm -rf "$DATA"
fi
if [ ! -d "$DATA" ]; then
  mkdir -p "$DATA"
  [ "$(id -u)" = "0" ] && chown postgres "$DATA"
  "${RUN_AS[@]}" "$PGBIN/initdb" -D "$DATA" -U postgres --auth=trust -E UTF8 >/dev/null
fi
if ! "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
  "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$DATA" -l "$DATA/log" -o "-p $PORT -k /tmp" start >/dev/null
fi
PSQL=(psql -h 127.0.0.1 -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -q)
for i in $(seq 1 30); do "${PSQL[@]}" -d postgres -c 'select 1' >/dev/null 2>&1 && break; sleep 0.5; done
if ! "${PSQL[@]}" -d postgres -tAc "select 1 from pg_database where datname='volexplorer'" | grep -q 1; then
  "${PSQL[@]}" -d postgres -c 'create database volexplorer'
  "${PSQL[@]}" -d volexplorer -f supabase/local/bootstrap.sql
  for f in supabase/migrations/*.sql; do "${PSQL[@]}" -d volexplorer -f "$f"; done
fi
echo "DATABASE_URL=postgres://postgres@127.0.0.1:$PORT/volexplorer"
