import { sql, type Kysely } from "kysely";

/**
 * A worker before 060 takes the old marker of a Terraform Environment for
 * Drift after its Handover, and it would merge a pull request that was copied
 * from the previous Instance. The fences of 045, 052, 054 and 055 stay. Tests
 * that run an older migration again restore this fence with it.
 */
export async function fenceTerraformDispatch(db: Kysely<unknown>) {
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform'
        and (current_setting('nsgfw.terraform_worker',true) is distinct from '054'
          or current_setting('nsgfw.terraform_members',true) is distinct from '052'
          or current_setting('nsgfw.terraform_imports',true) is distinct from '055'
          or (current_setting('nsgfw.terraform_handover',true) is distinct from '060'
            and exists(select from recovery_handover h where h.environment_id=environment.id))
          or (coalesce(terraform_settings->>'provider','GitHub')<>'GitHub'
            and current_setting('nsgfw.terraform_providers',true) is distinct from '045'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
}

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
  // A pull request of the previous Instance that was open, merged or timed out
  // when the database was copied. The worker closes an open one and never
  // merges it. Azure can show the others at any time.
  await sql`alter table terraform_stage add column if not exists copied boolean not null default false`.execute(
    db,
  );
  // In a Terraform Environment nobody rewrites the tags in Azure: the next
  // pull request of each root module carries the new Instance ID. Until Azure
  // shows it, verified_at stays open and the old marker counts as this
  // Instance's own. As at ARM dispatch, the copied Deployments write nothing:
  // the next Version plans their changes again.
  // A checkpoint can still hold the marker of an earlier Copy: 031 left the
  // Managed ASGs out of the Handovers that were confirmed before. Every
  // previous_instance on record is a former ID of this Instance.
  await sql`create or replace function record_handover_marker() returns trigger language plpgsql security definer as $$
    declare previous text[] := new.previous_instances::text[]||array(select r.previous_instance::text
      from recovery_handover_resource r where r.previous_instance<>new.new_instance);
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform') then
        insert into recovery_handover_resource(environment_id,new_instance,resource_id,previous_instance)
          select new.environment_id,new.new_instance,lower(d.resource_id),(d.arm_state#>>'{tags,nsgfw-managed-by}')::uuid
          from (select resource_id,arm_state from deployed_state where environment_id=new.environment_id and kind='nsg'
            union all select resource_id,arm_state from deployed_member where environment_id=new.environment_id and kind='asg') d
          where d.arm_state#>>'{tags,nsgfw-managed-by}'=any(previous)
          on conflict(environment_id,new_instance,resource_id) do nothing;
        update terraform_stage set copied=true,status=case status when 'merged' then 'applyTimeout' else status end
          where environment_id=new.environment_id and status in ('publishing','open','merged','applyTimeout');
        -- What such a pull request creates carries the old marker too, but it
        -- has no checkpoint yet.
        insert into recovery_handover_resource(environment_id,new_instance,resource_id,previous_instance)
          select new.environment_id,new.new_instance,lower(r.key),(r.value#>>'{tags,nsgfw-managed-by}')::uuid
          from terraform_stage s, jsonb_each_text(s.files) f(path,bytes),
            lateral (select * from jsonb_each(f.bytes::jsonb->'nsgs') union all select * from jsonb_each(f.bytes::jsonb->'asgs')) r
          where s.environment_id=new.environment_id and s.copied and s.status in ('publishing','open','applyTimeout')
            and r.value#>>'{tags,nsgfw-managed-by}'<>new.new_instance::text
          order by s.version desc,s.position desc
          on conflict(environment_id,new_instance,resource_id) do nothing;
        update terraform_overwrite set consumed=true,error='The Overwrite was requested before the Handover.'
          where environment_id=new.environment_id and not consumed;
        update arm_resource_write set status='superseded'
          where environment_id=new.environment_id and version<=new.copied_through and status in ('pending','inflight','uncertain');
        delete from arm_deployment_retry where environment_id=new.environment_id and version<=new.copied_through;
        update arm_deployment set status='superseded',error=null
          where environment_id=new.environment_id and version<=new.copied_through and status in ('queued','running','waiting','failed');
      end if;
      perform transfer_handover_marker(new.environment_id,previous,new.new_instance);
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
  // An API before 040 approves without a look at the Deployment mode and then
  // writes the tags through ARM. It stays fenced.
  await sql`create or replace function fence_terraform_handover() returns trigger language plpgsql as $$
    begin
      if new.approved_actor is not null and current_setting('nsgfw.terraform_handover',true) is distinct from '060'
        and exists(select from environment where id=new.environment_id and deployment_mode='Terraform') then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await fenceTerraformDispatch(db);
  // The worker closes the open markers. Grantees with column-level INSERT
  // (pg_attribute.attacl) count too, as in migration 049.
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public'
      else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c, lateral (select * from aclexplode(c.relacl) union all
        select x.* from pg_attribute t, lateral aclexplode(t.attacl) x where t.attrelid=c.oid) a
      where c.oid='arm_environment_lease'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select,update(verified_at) on recovery_handover_resource to %s',principal.name);
    end loop;
  end $$`.execute(db);
  // Handovers that were confirmed before, also of an earlier Copy.
  await sql`do $$ declare h record; begin
    for h in select environment_id,new_instance,previous_instances::text[]||array(select r.previous_instance::text
        from recovery_handover_resource r where r.previous_instance<>c.new_instance) previous
      from recovery_handover c where confirmed_at is not null
    loop perform transfer_handover_marker(h.environment_id,h.previous,h.new_instance); end loop;
  end $$`.execute(db);
}
