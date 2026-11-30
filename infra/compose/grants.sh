#!/bin/sh
set -eu

export PGPASSWORD="$(cat /run/secrets/owner_password)"
cd /opt/nsgfw/sql
psql -X -v ON_ERROR_STOP=1 -v api_role=nsgfw_api -v worker_role=nsgfw_runtime \
  -f grant-serving-roles.sql -f verify-split-roles.sql -f grant-pgboss-health.sql
psql -X -v ON_ERROR_STOP=1 -v runtime_role=nsgfw_api \
  -f grant-audit-runtime.sql -f grant-drift-runtime.sql
exec psql -X -v ON_ERROR_STOP=1 -v runtime_role=nsgfw_runtime \
  -v audit_worker=true -v drift_worker=true -v bearer_api=false \
  -f grant-audit-runtime.sql -f grant-drift-runtime.sql -f grant-pgboss-runtime.sql
