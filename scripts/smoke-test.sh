#!/bin/bash
# Boots the built server (dist/) against a throwaway local Postgres and exercises it over HTTP.
# Usage: SMOKE_DATABASE_URL=postgresql://user:pass@localhost:5432/db ./scripts/smoke-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# This pushes the schema and writes data, so it refuses anything but a local database.
if [[ ! ${SMOKE_DATABASE_URL:-} =~ ^postgres(ql)?://[^@/?]+@(localhost|127\.0\.0\.1)(:[0-9]+)?/[A-Za-z0-9_]+$ ]]; then
  echo "SMOKE_DATABASE_URL must point at a database on localhost" >&2
  exit 1
fi

# Everything is set explicitly so that values from a local .env file are never used.
export DATABASE_URL="$SMOKE_DATABASE_URL" DATABASE_URL_UNPOOLED="$SMOKE_DATABASE_URL"
export PORT="${SMOKE_PORT:-3999}" NODE_ENV=production
export S3_BUCKET= DB_CA_CERT= TRUST_PROXY= CORS_ALLOWLIST=
UPLOAD_DIR=$(mktemp -d)
log=$(mktemp)
export UPLOAD_DIR
server=
cleanup() {
  status=$?
  [[ -n $server ]] && kill "$server" 2>/dev/null || true
  if [[ $status != 0 ]]; then
    echo "--- server log" >&2
    tail -40 "$log" >&2
  fi
  rm -rf "$UPLOAD_DIR" "$log"
}
trap cleanup EXIT

echo "Creating schema and an admin account"
npx drizzle-kit push --force >/dev/null
export ADMIN_EMAIL=smoke-admin@example.test
ADMIN_PASSWORD=$(openssl rand -hex 16)
export ADMIN_PASSWORD
npx tsx scripts/seed-admin.ts >/dev/null

echo "Checking that startup fails without JWT_SECRET"
if JWT_SECRET= node dist/server.js >"$log" 2>&1; then
  echo "Server started without JWT_SECRET" >&2
  exit 1
fi
grep -q 'JWT_SECRET is not set' "$log"

JWT_SECRET=$(openssl rand -hex 32)
export JWT_SECRET
node dist/server.js >"$log" 2>&1 &
server=$!

node scripts/smoke-check.mjs "http://127.0.0.1:$PORT"
