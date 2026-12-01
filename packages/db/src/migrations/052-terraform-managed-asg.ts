import { sql, type Kysely } from "kysely";
import { armWriteTimeoutMs } from "@nsgfw/model/environments";
import { memberStepsRequired } from "./042-asg-member-steps.js";

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  // A 045 or 049 worker plans a Terraform Environment without member steps:
  // it holds every write behind a Managed ASG member, records the plan as one
  // with member steps and leaves the Deployment running. Only a worker that
  // puts member steps into pull requests may lease a Terraform Environment.
  // The 049 fence stays: an older worker fails an Adopt or confirmed Drift.
  await sql`create or replace function fence_terraform_dispatch() returns trigger language plpgsql as $$
    begin
      if exists(select from environment where id=new.environment_id and deployment_mode='Terraform'
        and (current_setting('nsgfw.terraform_worker',true) is distinct from '049'
          or current_setting('nsgfw.terraform_members',true) is distinct from '052'
          or (coalesce(terraform_settings->>'provider','GitHub')<>'GitHub'
            and current_setting('nsgfw.terraform_providers',true) is distinct from '045'))) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`update arm_environment_lease l set expires_at=clock_timestamp()
    from environment e where e.id=l.environment_id and e.deployment_mode='Terraform'
    and l.owner is not null and l.expires_at>clock_timestamp()`.execute(db);
  // The latest plan such a worker held is planned again with member steps.
  // Other Deployments keep their plans, payloads and retry history.
  await sql`update arm_deployment d set member_steps_planned=false from environment e
    where e.id=d.environment_id and e.deployment_mode='Terraform' and d.member_steps_planned
      and not exists(select from arm_deployment n where n.environment_id=d.environment_id and n.version>d.version)
      and ((d.status='failed' and d.error=${sql.lit(memberStepsRequired)}) or (d.status in ('running','waiting')
        and exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
          and w.status='failed' and w.error=${sql.lit(memberStepsRequired)})))`.execute(
    db,
  );
  // Opening or closing a hold plans Terraform Environments again too.
  const permitWindowMs = Math.max(15_000, armWriteTimeoutMs);
  await sql`create or replace function queue_managed_asg_jobs() returns trigger language plpgsql security definer as $$
    declare tenant text; lease_end timestamptz; takeover timestamptz;
      permit_window constant interval := interval '1 millisecond' * ${sql.lit(permitWindowMs)};
    begin
      if not exists(select from managed_asg_hold where first_version=new.number or end_version=new.number) then return null; end if;
      select tenant_id into strict tenant from change_set where id=new.set_id;
      select max(l.expires_at) into lease_end from arm_write_budget b
        join arm_environment_lease l on l.environment_id=b.environment_id
        join environment e on e.id=b.environment_id where e.tenant_id=tenant and b.reserved_at is not null and b.closed_at is null;
      select max(l.managed_asg_takeover_at) into takeover from arm_environment_lease l
        join environment e on e.id=l.environment_id where e.tenant_id=tenant;
      if lease_end is not null or takeover is not null then
        if greatest(lease_end,takeover)+permit_window>clock_timestamp() then
          raise exception 'Managed ASG publication awaits an ARM write permit' using errcode='55P03';
        end if;
        if not pg_try_advisory_xact_lock(1314080582,95) then
          raise exception 'Managed ASG publication awaits an ARM send' using errcode='55P03';
        end if;
      end if;
      update arm_environment_lease l set managed_asg_takeover_at=null from environment e
        where e.id=l.environment_id and e.tenant_id=tenant and l.managed_asg_takeover_at is not null;
      update arm_environment_lease l set expires_at=clock_timestamp() from environment e where e.id=l.environment_id
        and e.tenant_id=tenant and l.owner is not null and not l.managed_asg_planner and l.expires_at>clock_timestamp();
      insert into arm_deployment(environment_id,version)
        select e.id,new.number from environment e where e.tenant_id=tenant and (
          exists(select from managed_asg_hold f where f.id=e.id::text and (f.first_version=new.number or f.end_version=new.number))
          or exists(select from arm_resource_write w where w.environment_id=e.id and w.status in ('pending','inflight','uncertain'))
          or exists(select from drift_overwrite q where q.environment_id=e.id and not q.consumed))
        on conflict do nothing;
      return null;
    end $$`.execute(db);
  await sql`do $$ begin execute format('alter function queue_managed_asg_jobs() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
}
