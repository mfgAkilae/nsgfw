-- Run on PostgreSQL 17 as the actual worker login after applying the grants.
\set ON_ERROR_STOP on
do $$
declare
  relation regclass;
  column_name text;
begin
  if has_schema_privilege(current_user, 'pgboss', 'CREATE')
     or has_schema_privilege(current_user, current_schema(), 'CREATE')
     or has_database_privilege(current_user, current_database(), 'CREATE')
     or pg_has_role(current_user, (select nspowner from pg_namespace where nspname = 'pgboss'), 'MEMBER') then
    raise exception 'Worker can create schemas or administer the queue schema';
  end if;

  for relation in
    select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'pgboss' and c.relkind in ('r','p','S')
  loop
    if (select relkind = 'S' from pg_class where oid = relation) then
      if has_sequence_privilege(current_user, relation, 'USAGE,SELECT,UPDATE') then
        raise exception 'Unexpected sequence access on %', relation;
      end if;
    elsif has_table_privilege(current_user, relation, 'TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
       or has_any_column_privilege(current_user, relation, 'REFERENCES') then
      raise exception 'Unexpected administrative privilege on %', relation;
    elsif relation not in ('pgboss.version'::regclass, 'pgboss.queue'::regclass,
          'pgboss.schedule'::regclass, 'pgboss.job'::regclass, 'pgboss.job_common'::regclass,
          'pgboss.job_dependency'::regclass, 'pgboss.instance'::regclass)
       and (has_any_column_privilege(current_user, relation, 'SELECT,INSERT,UPDATE')
            or has_table_privilege(current_user, relation, 'DELETE')) then
      raise exception 'Unexpected worker access on %', relation;
    end if;
  end loop;

  foreach relation in array array['pgboss.version'::regclass, 'pgboss.queue'::regclass,
       'pgboss.schedule'::regclass, 'kysely_migration'::regclass,
       'kysely_migration_lock'::regclass]
  loop
    if has_any_column_privilege(current_user, relation, 'INSERT')
       or has_table_privilege(current_user, relation, 'DELETE,UPDATE,TRUNCATE,TRIGGER,MAINTAIN') then
      raise exception 'Unexpected control table grant on %', relation;
    end if;
    for column_name in
      select attname from pg_attribute where attrelid = relation and attnum > 0 and not attisdropped
    loop
      if has_column_privilege(current_user, relation, column_name, 'UPDATE') <> (case relation
        when 'pgboss.version'::regclass then column_name in ('cron_on','flow_on','monitor_backoff_on')
        when 'pgboss.schedule'::regclass then column_name in ('sent_on','last_job_id')
        when 'pgboss.queue'::regclass then column_name in ('monitor_claim_on','monitor_on','maintain_on',
          'deferred_count','blocked_count','queued_count','ready_count','active_count','failed_count',
          'retained_count','retained_on','total_count','singletons_active','ready_history')
        else false end) then
        raise exception 'Unexpected effective UPDATE privilege on %.%', relation, column_name;
      end if;
    end loop;
  end loop;
end $$;
