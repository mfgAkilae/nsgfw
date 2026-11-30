import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Drift of a Managed ASG and of the Managed ASG membership of a network
  // interface. A 042 worker reads only nsg and subnet Drift and removes the
  // other rows on its next poll; the next current poll finds them again.
  await sql`alter table resource_drift drop constraint if exists resource_drift_kind_check`.execute(
    db,
  );
  await sql`alter table resource_drift add constraint resource_drift_kind_check
    check (kind in ('nsg','subnet','asg','nic'))`.execute(db);
  // The network interface a membership Drift is about: its VNet, IPv4
  // addresses and region, also when the tool never wrote it.
  await sql`alter table resource_drift add column if not exists member jsonb`.execute(
    db,
  );
  // A network interface with open membership Drift confirms no peer wait.
  await sql`create or replace view peer_write_confirmation as select s.environment_id,lower(s.resource_id) resource,
    sha256(convert_to(s.value::text,'UTF8')) target_hash,s.confirmed_at from deployed_state s
    join environment_member m on m.environment_id=s.environment_id and m.resource='/subscriptions/'||lower(split_part(s.resource_id,'/',3))
    where s.confirmed_at is not null
      and not exists(select from arm_resource_write active where active.environment_id=s.environment_id
        and lower(active.resource_id)=lower(s.resource_id) and active.status in ('inflight','uncertain'))
      and not exists(select from recovery_handover h where h.environment_id=s.environment_id and h.confirmed_at is null) and not exists(select from resource_drift d where
      d.environment_id=s.environment_id and d.kind=s.kind and d.resource_id=lower(s.resource_id))
    union all select s.environment_id,lower(s.resource_id),sha256(convert_to(s.value::text,'UTF8')),s.confirmed_at from deployed_member s
    join environment_member m on m.environment_id=s.environment_id and m.resource='/subscriptions/'||lower(split_part(s.resource_id,'/',3))
    where s.confirmed_at is not null
      and not exists(select from arm_resource_write active where active.environment_id=s.environment_id
        and lower(active.resource_id)=lower(s.resource_id) and active.status in ('inflight','uncertain'))
      and not exists(select from recovery_handover h where h.environment_id=s.environment_id and h.confirmed_at is null)
      and not exists(select from resource_drift d where
      d.environment_id=s.environment_id and d.kind=s.kind and d.resource_id=lower(s.resource_id))`.execute(
    db,
  );
}
