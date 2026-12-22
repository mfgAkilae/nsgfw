import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Serialize with publications and the workers' writes to the checkpoints.
  await sql`select pg_advisory_xact_lock(1314080582,69)`.execute(db);
  // 031 transferred the marker of Managed NSGs only. Managed ASGs carry it
  // too since 042. An ASG adopted in place that has no marker yet keeps
  // none. An Overwrite that is not sent yet writes the current Instance ID.
  await sql`create or replace function transfer_handover_marker(env uuid, previous text[], current_instance uuid) returns void
    language plpgsql security definer as $$
    declare marker constant text[] := '{tags,nsgfw-managed-by}'; field constant text := 'tags/nsgfw-managed-by';
      shown constant text := to_jsonb(current_instance::text)::text;
    begin
      update deployed_state set arm_state=jsonb_set(arm_state,marker,to_jsonb(current_instance::text),false)
        where environment_id=env and arm_state#>>marker=any(previous);
      update deployed_member set arm_state=jsonb_set(arm_state,marker,to_jsonb(current_instance::text),false)
        where environment_id=env and kind='asg' and arm_state#>>marker=any(previous);
      update arm_resource_write set target=jsonb_set(target,marker,to_jsonb(current_instance::text),false)
        where environment_id=env and id like 'overwrite/%' and status='pending' and target#>>marker=any(previous);
      -- Drift of the marker alone is resolved. Other Drift stays open
      -- against the new checkpoint.
      delete from resource_drift d where d.environment_id=env and d.kind in ('nsg','asg') and d.baseline#>>marker=any(previous)
        and not exists(select from jsonb_array_elements(d.differences) f where f->>'field'<>field or f->>'azure'<>shown);
      update resource_drift d set baseline=jsonb_set(d.baseline,marker,to_jsonb(current_instance::text),false),
        differences=(select jsonb_agg(case when f->>'field'=field then jsonb_set(f,'{deployed}',to_jsonb(shown)) else f end order by n)
          from jsonb_array_elements(d.differences) with ordinality e(f,n) where f->>'field'<>field or f->>'azure'<>shown)
        where d.environment_id=env and d.kind in ('nsg','asg') and d.baseline#>>marker=any(previous);
    end $$`.execute(db);
  await sql`create or replace function record_handover_marker() returns trigger language plpgsql security definer as $$
    begin
      perform transfer_handover_marker(new.environment_id,new.previous_instances::text[],new.new_instance);
      return null;
    end $$`.execute(db);
  for (const signature of [
    "transfer_handover_marker(uuid,text[],uuid)",
    "record_handover_marker()",
  ])
    await sql`do $$ begin execute format('alter function %s set search_path to pg_catalog, %I, pg_temp',${sql.lit(signature)},current_schema()); end $$`.execute(
      db,
    );
  await sql`revoke all on function transfer_handover_marker(uuid,text[],uuid) from public`.execute(
    db,
  );
  // Handovers that were confirmed before, also of an earlier Copy.
  await sql`do $$ declare h record; begin
    for h in select environment_id,new_instance,previous_instances::text[]||array(select r.previous_instance::text
        from recovery_handover_resource r where r.environment_id=c.environment_id and r.previous_instance<>c.new_instance) previous
      from recovery_handover c where confirmed_at is not null
    loop perform transfer_handover_marker(h.environment_id,h.previous,h.new_instance); end loop;
  end $$`.execute(db);
}
