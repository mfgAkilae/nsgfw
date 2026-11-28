import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // A batch upgrade holds its DDL locks through 022a. Use the worker's order
  // before taking either write table, including when upgrading from 021b.
  await sql`lock table arm_environment_lease in exclusive mode`.execute(db);
  await sql`alter table arm_deployment add column prechecked boolean not null default false`.execute(
    db,
  );
  // Existing publishers now project the same ownership tag as the worker.
  await sql`do $$ declare publisher name; begin
    for publisher in select distinct r.rolname from pg_class c,
      lateral aclexplode(c.relacl) a join pg_roles r on r.oid=a.grantee
      where c.oid='rule_base_version'::regclass and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select(id) on nsgfw_instance to %I',publisher);
    end loop;
  end $$`.execute(db);
  // The holder resolves historical rows lazily. A migration cannot mutate
  // an in-flight write or Deployment fenced by another process's live lease.
  await sql`alter table arm_resource_write add column region text`.execute(db);
  // During a rolling upgrade, the old subscription-only pacer must not
  // issue another permit until all regional reservations have expired.
  // Both worker versions reserve under the same publication lock.
  await sql`create function guard_legacy_write_budget() returns trigger language plpgsql as $$
    begin
      if exists(select from arm_write_budget where starts_with(subscription,new.subscription || '/') and available_at>clock_timestamp())
      then return null; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger guard_legacy_write_budget before insert on arm_write_budget
    for each row when (position('/' in new.subscription)=0) execute function guard_legacy_write_budget()`.execute(
    db,
  );
}
