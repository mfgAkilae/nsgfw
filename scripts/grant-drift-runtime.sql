-- Run as the schema owner after migrate, once for each effective serving login.
\set ON_ERROR_STOP on
\if :{?drift_worker}
\else
\set drift_worker false
\endif
begin;
revoke all on drift_check, resource_drift from public, :"runtime_role";
revoke all on drift_overwrite from public, :"runtime_role";
grant select(id,environment_id,resource_id,automatic,requested_at,actor_name,version,consumed,scopes), insert(environment_id,version,resource_id,baseline,differences,scopes,actor_name,actor,recovery_confirmed,automatic) on drift_overwrite to :"runtime_role";
grant select on drift_check, resource_drift to :"runtime_role";
\if :drift_worker
select has_column_privilege(:'runtime_role','arm_resource_write','confirmed_at','UPDATE') as deployment_writer \gset
\if :deployment_writer
grant select, update(consumed) on drift_overwrite to :"runtime_role";
grant insert, update on drift_check to :"runtime_role";
grant insert, update, delete on resource_drift to :"runtime_role";
\else
do $$ begin raise exception 'Drift worker needs the ARM checkpoint UPDATE grant'; end $$;
\endif
\else
select not exists (
  select from pg_roles r cross join (values ('drift_check'), ('resource_drift')) t(name)
  where pg_has_role(:'runtime_role',r.oid,'SET') and (
    has_table_privilege(r.oid,t.name,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
    or has_any_column_privilege(r.oid,t.name,'INSERT,UPDATE,REFERENCES')
  )
) as read_only \gset
\if :read_only
\else
do $$ begin raise exception 'Drift Reader inherits write, ownership, or SET ROLE access'; end $$;
\endif
\endif
commit;
