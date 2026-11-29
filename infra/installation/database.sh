#!/usr/bin/env bash
set -euo pipefail
PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)
export PGPASSWORD
scripts=$(cd "$(dirname "$0")/../../scripts" && pwd)
if [[ $1 == logins ]]; then
  psql -X -v ON_ERROR_STOP=1 -v migrator="$MIGRATOR_OID" -v tool="$TOOL_OID" <<'SQL'
BEGIN;
SELECT pgaadauth_create_principal_with_oid('nsgfw_tool', :'tool', 'service', false, false)
WHERE NOT EXISTS (SELECT FROM pgaadauth_list_principals(false) AS p(role_name, principal_type, oid) WHERE role_name='nsgfw_tool' AND p.oid=:'tool');
SELECT pgaadauth_create_principal_with_oid('nsgfw_migrator', :'migrator', 'service', false, false)
WHERE NOT EXISTS (SELECT FROM pgaadauth_list_principals(false) AS p(role_name, principal_type, oid) WHERE role_name='nsgfw_migrator' AND p.oid=:'migrator');
GRANT nsgfw_migrator TO CURRENT_USER;
GRANT CREATE ON DATABASE postgres TO nsgfw_migrator;
GRANT CREATE ON SCHEMA public TO nsgfw_migrator;
COMMIT;
SQL
else
  export PGOPTIONS='-c role=nsgfw_migrator'
  psql -X -v ON_ERROR_STOP=1 -v combined_role=nsgfw_tool -v runtime_role=nsgfw_tool -v audit_worker=true -v drift_worker=true \
    -f "$scripts/test-image-roles.sql" -f "$scripts/grant-audit-runtime.sql" \
    -f "$scripts/grant-drift-runtime.sql" -f "$scripts/grant-pgboss-runtime.sql" -f "$scripts/verify-hosting-grants.sql"
fi
