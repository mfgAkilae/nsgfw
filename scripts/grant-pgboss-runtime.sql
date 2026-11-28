-- Run with psql as the schema owner after --role migrate.
-- Pass the serving role's name with -v runtime_role=...
\set ON_ERROR_STOP on
begin;

-- Supervision visits every configured queue and names its job table directly.
-- Fail before replacing any grants if an upgrade changes that layout.
do $$
begin
  if exists (select from pgboss.queue where table_name <> 'job_common') then
    raise exception 'Review worker grants for dedicated pg-boss job partitions';
  end if;
end $$;

-- Replace direct grants from earlier installations in the dedicated schema.
revoke all on schema pgboss from :"runtime_role";
revoke all on all tables in schema pgboss from :"runtime_role";
revoke all on all sequences in schema pgboss from :"runtime_role";
grant usage on schema pgboss to :"runtime_role";
grant execute on function pgboss.job_now() to :"runtime_role";

-- Contractor checks the marker. Cron, flow resolution and monitor backoff
-- share the same row. BAM, the schema version and reindex stay owner-only.
grant select (version, cron_on, flow_on, monitor_backoff_on),
      update (cron_on, flow_on, monitor_backoff_on)
  on pgboss.version to :"runtime_role";

-- Supervision claims queues and caches counts. Only migrate defines queues,
-- including the physical partition that pg-boss addresses by name.
grant select, update (monitor_claim_on, monitor_on, maintain_on, deferred_count,
      blocked_count, queued_count, ready_count, active_count, failed_count,
      retained_count, retained_on, total_count, singletons_active, ready_history)
  on pgboss.queue to :"runtime_role";
grant select, update (sent_on, last_job_id)
  on pgboss.schedule to :"runtime_role";

-- Scheduled sends and cross-partition dependency resolution address the
-- parent. Fetch, completion, retry and retention address job_common directly.
grant select, insert, update (pending_dependencies, blocked, start_after)
  on pgboss.job to :"runtime_role";
grant select, insert, update, delete on pgboss.job_common to :"runtime_role";
grant select, delete on pgboss.job_dependency to :"runtime_role";
grant select, insert, update, delete on pgboss.instance to :"runtime_role";
commit;
