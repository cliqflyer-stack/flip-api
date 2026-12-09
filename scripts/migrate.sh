#!/bin/bash
# Applies the SQL files in drizzle/ that have not run yet, in filename order, and records each
# one in the schema_migrations table. Used by the deploy (on the EC2 instance, before the new
# code starts) and by CI. Needs only psql, so it does not depend on node_modules.
#
# Connection, first match wins:
#   MIGRATE_ENV_FILE  a KEY=value file such as /etc/flip/api.env (read, never sourced)
#   DATABASE_URL_UNPOOLED, then DATABASE_URL, from the environment
# DB_CA_CERT (path) turns on certificate-checked TLS, as the API does for RDS.
#
# Rules for the files (see infra/aws/README.md):
#   - name NNNN_description.sql; never edit a file after it has been merged
#   - additive and safe to run twice (IF NOT EXISTS, IF EXISTS, guarded UPDATEs), because
#     the old API release keeps serving traffic while a migration runs
#   - one BEGIN ... COMMIT per file
set -euo pipefail
cd "$(dirname "$0")/.."

dir="${MIGRATIONS_DIR:-drizzle}"

env_value() { # env_value KEY: the value from MIGRATE_ENV_FILE, or empty
  [[ -n ${MIGRATE_ENV_FILE:-} ]] || return 0
  grep -m1 "^$1=" "$MIGRATE_ENV_FILE" | cut -d= -f2- || true
}

url=""
ca="${DB_CA_CERT:-}"
if [[ -n ${MIGRATE_ENV_FILE:-} ]]; then
  url=$(env_value DATABASE_URL_UNPOOLED)
  [[ -n $url ]] || url=$(env_value DATABASE_URL)
  [[ -n $ca ]] || ca=$(env_value DB_CA_CERT)
fi
[[ -n $url ]] || url="${DATABASE_URL_UNPOOLED:-${DATABASE_URL:-}}"
if [[ -z $url ]]; then
  echo "No database URL: set MIGRATE_ENV_FILE, DATABASE_URL_UNPOOLED or DATABASE_URL" >&2
  exit 1
fi

if [[ -n $ca ]]; then
  export PGSSLMODE=verify-full PGSSLROOTCERT="$ca"
fi
# Give up instead of queueing behind a long query: a stuck lock must not hang the deploy.
export PGOPTIONS="-c lock_timeout=15000 -c client_min_messages=warning"

sql() { psql "$url" -X -q -v ON_ERROR_STOP=1 "$@"; }

sql -c "CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"

applied=0
shopt -s nullglob
for file in "$dir"/[0-9][0-9][0-9][0-9]_*.sql; do
  name=$(basename "$file")
  if [[ ! $name =~ ^[0-9]{4}_[A-Za-z0-9_]+\.sql$ ]]; then
    echo "Refusing migration with an unexpected name: $name" >&2
    exit 1
  fi
  done_already=$(sql -tA -c "SELECT 1 FROM schema_migrations WHERE filename = '$name'")
  if [[ $done_already == 1 ]]; then
    continue
  fi
  echo "Applying $name"
  sql -f "$file"
  sql -c "INSERT INTO schema_migrations (filename) VALUES ('$name') ON CONFLICT DO NOTHING"
  applied=$((applied + 1))
done

if [[ $applied == 0 ]]; then
  echo "Database is up to date"
else
  echo "Applied $applied migration(s)"
fi
