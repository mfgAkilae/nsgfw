#!/bin/sh
set -eu

export OWNER_PASSWORD="$(cat /run/secrets/owner_password)"
export API_PASSWORD="$(cat /run/secrets/api_password)"
export RUNTIME_PASSWORD="$(cat /run/secrets/runtime_password)"
for password in "$OWNER_PASSWORD" "$API_PASSWORD" "$RUNTIME_PASSWORD"; do
  case "$password" in
    ''|*[!0-9a-f]*) echo "Database passwords must be lowercase hex." >&2; exit 1 ;;
  esac
done
psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv owner_password OWNER_PASSWORD
\getenv api_password API_PASSWORD
\getenv runtime_password RUNTIME_PASSWORD
begin;
create role nsgfw_migrator login password :'owner_password';
create role nsgfw_api login password :'api_password';
create role nsgfw_runtime login password :'runtime_password';
revoke all on database nsgfw from public;
grant connect, create on database nsgfw to nsgfw_migrator;
grant connect on database nsgfw to nsgfw_api, nsgfw_runtime;
grant create on schema public to nsgfw_migrator;
commit;
SQL
