import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  // From issue 230 a barrier can wait for NSG and subnet writes. A worker of
  // 053 to 055 handles it like a member-step boundary: it does not compare
  // the target of such a write in another Environment again, gives the
  // barrier no new targets when it plans again, and passes the writes before
  // a confirmed one on to no Version that supersedes it. It may not claim an
  // Environment while a Deployment there that is not finished holds such a
  // barrier. The fence of 053 stays, and barriers after network interfaces
  // alone stay open to such a worker.
  await sql`create function fence_nsg_barriers() returns trigger language plpgsql security definer as $$
    begin
      if new.owner is not null and current_setting('nsgfw.nsg_barriers',true) is distinct from '057'
        and exists(select from arm_resource_write w join arm_deployment d using(environment_id,version)
          where w.environment_id=new.environment_id and w.kind='memberBarrier' and d.status in ('queued','running','waiting','failed')
          and exists(select from jsonb_array_elements(w.dependencies) dep where dep->>'id' like 'nsg:%' or dep->>'id' like 'subnet:%')) then
        return null;
      end if;
      return new;
    end $$`.execute(db);
  await sql`do $$ begin execute format('alter function fence_nsg_barriers() set search_path to pg_catalog, %I, pg_temp',current_schema()); end $$`.execute(
    db,
  );
  await sql`revoke all on function fence_nsg_barriers() from public`.execute(
    db,
  );
  await sql`create trigger fence_nsg_barriers before insert or update of owner on arm_environment_lease
    for each row execute function fence_nsg_barriers()`.execute(db);
  await sql`update arm_environment_lease l set expires_at=clock_timestamp()
    where l.owner is not null and l.expires_at>clock_timestamp()
    and exists(select from arm_resource_write w join arm_deployment d using(environment_id,version)
      where w.environment_id=l.environment_id and w.kind='memberBarrier' and d.status in ('queued','running','waiting','failed')
      and exists(select from jsonb_array_elements(w.dependencies) dep where dep->>'id' like 'nsg:%' or dep->>'id' like 'subnet:%'))`.execute(
    db,
  );
}
