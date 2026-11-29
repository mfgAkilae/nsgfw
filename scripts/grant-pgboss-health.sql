-- Run with psql as the schema owner after --role migrate.
-- Pass the API-only role with -v api_role=...
\set ON_ERROR_STOP on
begin;
grant usage on schema pgboss to :"api_role";
grant select (name, state, completed_on, started_on, expire_seconds)
  on pgboss.job to :"api_role";
commit;
