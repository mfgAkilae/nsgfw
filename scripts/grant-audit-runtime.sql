-- Run after migrate with the owner connection and -v runtime_role=<serving role>.
\set ON_ERROR_STOP on
begin;
revoke all on audit_entry, audit_stdout from public, :"runtime_role";
grant select, insert on audit_entry to :"runtime_role";
grant select, update(delivered) on audit_stdout to :"runtime_role";
-- Reject indirect grants and roles that could become an application table owner.
select not exists (
  select from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in (current_schema(), 'pgboss') and c.relkind in ('r','p')
    and pg_has_role(:'runtime_role',c.relowner,'MEMBER')
) and not has_table_privilege(:'runtime_role','audit_entry','UPDATE,DELETE,TRUNCATE,TRIGGER')
  and not has_any_column_privilege(:'runtime_role','audit_entry','UPDATE')
  and not exists (select from pg_namespace where nspname=current_schema() and pg_has_role(:'runtime_role',nspowner,'MEMBER'))
  as least_privilege \gset
\if :least_privilege
commit;
\else
do $$ begin raise exception 'Runtime role has schema/table ownership or conflicting audit privileges'; end $$;
\endif
