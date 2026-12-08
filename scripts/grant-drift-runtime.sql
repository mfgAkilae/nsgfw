-- Run as the schema owner after migrate, once for each effective serving login.
\set ON_ERROR_STOP on
\if :{?drift_worker}
\else
\set drift_worker false
\endif
begin;
select to_regclass('security_layer_read') is not null as security_layers \gset
select to_regclass('terraform_contract_file') is not null as terraform_drift \gset
revoke all on drift_check, resource_drift from public, :"runtime_role";
revoke all on drift_overwrite from public, :"runtime_role";
select exists(select from information_schema.columns where table_name='drift_overwrite' and column_name='members' and table_schema=current_schema()) as overwrite_members \gset
grant select(id,environment_id,resource_id,automatic,requested_at,actor_name,version,consumed,scopes), insert(environment_id,version,resource_id,baseline,differences,scopes,actor_name,actor,recovery_confirmed,automatic,replaces) on drift_overwrite to :"runtime_role";
\if :overwrite_members
grant insert(members) on drift_overwrite to :"runtime_role";
\endif
grant select on drift_check, resource_drift to :"runtime_role";
\if :security_layers
revoke all on security_layer_read from public, :"runtime_role";
grant select on security_layer_read to :"runtime_role";
\endif
\if :terraform_drift
revoke all on terraform_contract_check, terraform_contract_file from public, :"runtime_role";
revoke all on terraform_overwrite from public, :"runtime_role";
grant select on terraform_contract_check, terraform_contract_file to :"runtime_role";
grant select, insert(environment_id,version,root,path,reviewed,findings,scopes,actor_name,actor) on terraform_overwrite to :"runtime_role";
\endif
\if :drift_worker
select has_column_privilege(:'runtime_role','arm_resource_write','confirmed_at','UPDATE') as deployment_writer \gset
\if :deployment_writer
grant select, update(consumed) on drift_overwrite to :"runtime_role";
grant insert, update on drift_check to :"runtime_role";
grant insert, update, delete on resource_drift to :"runtime_role";
select to_regclass('peer_write_confirmation') is not null as peer_order \gset
\if :peer_order
grant update(confirmed_at) on deployed_state to :"runtime_role";
\endif
\if :security_layers
grant insert, update, delete on security_layer_read to :"runtime_role";
\endif
\if :terraform_drift
grant insert, update, delete on terraform_contract_check, terraform_contract_file to :"runtime_role";
grant update(consumed,position,error,import_position) on terraform_overwrite to :"runtime_role";
\endif
\else
do $$ begin raise exception 'Drift worker needs the ARM checkpoint UPDATE grant'; end $$;
\endif
\else
select not exists (
  select from pg_roles r cross join unnest(array[
    'drift_check'::regclass, 'resource_drift'::regclass, to_regclass('security_layer_read'),
    to_regclass('terraform_contract_check'), to_regclass('terraform_contract_file')
  ]) t(oid)
  where pg_has_role(:'runtime_role',r.oid,'SET') and (
    has_table_privilege(r.oid,t.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
    or has_any_column_privilege(r.oid,t.oid,'INSERT,UPDATE,REFERENCES')
  )
) as read_only \gset
\if :read_only
\else
do $$ begin raise exception 'Drift Reader inherits write, ownership, or SET ROLE access'; end $$;
\endif
\endif
commit;
