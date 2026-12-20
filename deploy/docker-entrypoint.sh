#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${HUB_OBJECT_DIR:-/state/am-objects}" /state/am-config

if [ -n "${DATABASE_URL:-}" ]; then
  echo "[agentmesh] waiting for postgres..."
  node -e '
import pg from "pg";
const url = process.env.DATABASE_URL;
for (let i = 0; i < 60; i++) {
  try {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("SELECT 1");
    await c.end();
    process.exit(0);
  } catch {
    await new Promise(r => setTimeout(r, 1000));
  }
}
console.error("Postgres not reachable");
process.exit(1);
'
  if [ "${HUB_SKIP_MIGRATE:-0}" != "1" ]; then
    echo "[agentmesh] running migrations..."
    node packages/database/migrate.js
  fi
fi

if [ "${HUB_RUN_WORKER:-1}" = "1" ]; then
  echo "[agentmesh] starting worker..."
  node apps/worker/index.js &
  WORKER_PID=$!
  trap 'kill $WORKER_PID 2>/dev/null || true' EXIT
fi

echo "[agentmesh] starting API..."
exec node apps/api/index.js
