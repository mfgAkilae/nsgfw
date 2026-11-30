#!/bin/sh
set -eu

# The published image accepts a URL. Build it inside the container from its mount.
password=$(cat /run/secrets/db_password)
case "$password" in
  ''|*[!0-9a-f]*) echo "Database password must be lowercase hex." >&2; exit 1 ;;
esac
export DATABASE_URL="postgresql://${PGUSER}:${password}@db:5432/nsgfw?sslmode=verify-full&sslrootcert=/run/db-ca.crt"
exec node apps/server/dist/index.js "$@"
