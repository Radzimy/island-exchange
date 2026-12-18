#!/usr/bin/env bash
# Runs every gateway test against a throwaway PostgreSQL 16 database, like CI does.
# The development database and a gateway that is already running are not touched.
#
#   ./scripts/test-e2e.sh
#
# Needs Docker running, Node 22 and `npm ci` done in services/gateway.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
gateway="$root/services/gateway"
tsx="$gateway/node_modules/.bin/tsx"
log="$(mktemp)"
container=""
gateway_pid=""

cleanup() {
  [ -z "$gateway_pid" ] || kill "$gateway_pid" 2>/dev/null || true
  [ -z "$container" ] || docker rm -fv "$container" >/dev/null 2>&1 || true
  rm -f "$log"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

fail() { echo "$1" >&2; exit 1; }

docker info >/dev/null 2>&1 || fail "Docker isn't running. Start it and try again."
[ -x "$tsx" ] || fail "Dependencies are missing. Run: npm ci --prefix services/gateway"

echo "Starting a throwaway database..."
# Docker picks a free port, so this can't reach the development database on 5433.
container="$(docker run -d -e POSTGRES_USER=exchange_admin -e POSTGRES_PASSWORD=test \
  -e POSTGRES_DB=island_exchange -p 127.0.0.1::5432 postgres:16-alpine)"
ready=""
for _ in $(seq 60); do
  # Over TCP, which only answers once the image has finished setting itself up.
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U exchange_admin -d island_exchange; then
    ready=1
    break
  fi
  sleep 1
done
[ -n "$ready" ] || fail "The database didn't start."

echo "Applying migrations..."
for file in "$root"/db/migrations/*.sql; do
  docker exec -i "$container" psql -q -v ON_ERROR_STOP=1 -U exchange_admin -d island_exchange \
    <"$file" >"$log" 2>&1 || { cat "$log" >&2; fail "$(basename "$file") failed."; }
done

db_port="$(docker port "$container" 5432/tcp | head -n 1 | sed 's/.*://')"
export DATABASE_URL="postgresql://exchange_admin:test@127.0.0.1:$db_port/island_exchange"
PORT="$(node -e 'const s = require("net").createServer().listen(0, () => { console.log(s.address().port); s.close(); })')"
export PORT
export GATEWAY_URL="http://localhost:$PORT"
export ALLOW_TEST_DATA=1

echo "Starting a test gateway on port $PORT..."
cd "$gateway"
node --import tsx src/server.ts >"$log" 2>&1 &
gateway_pid=$!
ready=""
for _ in $(seq 30); do
  kill -0 "$gateway_pid" 2>/dev/null || break
  if curl -sf "$GATEWAY_URL/api/v1/health" >/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
[ -n "$ready" ] || { tail -n 40 "$log" >&2; fail "The gateway didn't start."; }

failed=""
run() {
  echo
  echo "== $1"
  shift
  "$@" || failed="$failed ${*: -1}"
}

run "Type check" ./node_modules/.bin/tsc --noEmit
run "End-to-end tests" "$tsx" src/scripts/test-e2e.ts
run "Agency tests" "$tsx" src/scripts/test-agencies.ts
run "Audit chain" "$tsx" src/scripts/verify-audit.ts
run "Audit tamper tests" "$tsx" src/scripts/test-tamper.ts

echo
if [ -n "$failed" ]; then
  echo "Errors in the gateway log:" >&2
  grep '"level":[56]0' "$log" | tail -n 20 >&2 || echo "(none)" >&2
  fail "FAILED:$failed"
fi
echo "All tests passed."
