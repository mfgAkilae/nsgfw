-- Run after migrate with the owner connection and -v runtime_role=<serving role>.
\set ON_ERROR_STOP on
begin;
revoke all on audit_entry, audit_stdout from public, :"runtime_role";
revoke all on audit_verification from public, :"runtime_role";
grant select, update(request_id) on audit_verification to :"runtime_role";
\if :{?audit_worker}
\if :audit_worker
grant update(checked_at, through_id, checked, broken_id, recovery_id, anchor_id, anchor_hash)
  on audit_verification to :"runtime_role";
\endif
\endif
revoke all on bearer_denial, bearer_membership from public, :"runtime_role";
grant select, delete on bearer_denial to :"runtime_role";
\if :{?bearer_api}
\else
\set bearer_api true
\endif
\if :bearer_api
grant insert, update(attempts) on bearer_denial to :"runtime_role";
grant select, insert(tenant_id,object_id,refresh_until), update(groups,checked_at,refresh_until)
  on bearer_membership to :"runtime_role";
\else
-- The expiry publisher locks the latest directory observation at Commit.
grant select,update(refresh_until) on bearer_membership to :"runtime_role";
\endif
grant select, insert on audit_entry to :"runtime_role";
grant select, update(delivered) on audit_stdout to :"runtime_role";
grant execute on function audit_runtime_is_safe(name) to :"runtime_role";
grant execute on function audit_bearer_runtime_is_safe(name,boolean) to :"runtime_role";
select audit_bearer_runtime_is_safe(:'runtime_role', :'bearer_api'::boolean)
  and audit_runtime_is_safe(:'runtime_role')
  as least_privilege \gset
\if :least_privilege
commit;
\else
do $$ begin raise exception 'Runtime role has schema/table ownership or conflicting audit privileges'; end $$;
\endif
