import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table zone_operation (
    set_id uuid not null references change_set, revision integer not null,
    zone_id text not null, author_tenant text not null, author_id text not null,
    verb text not null check (verb='onboard'), value jsonb not null, pins jsonb not null,
    primary key(set_id,revision), unique(set_id,zone_id),
    check (value ? 'id' and value->>'id'=zone_id),
    foreign key(set_id,author_tenant,author_id) references change_set(id,tenant_id,owner_id)
  )`.execute(db);
  await sql`create table zone_pin_revision (
    set_id uuid not null, zone_id text not null, revision integer not null, pins jsonb not null,
    primary key(set_id,zone_id,revision),
    foreign key(set_id,zone_id) references zone_operation(set_id,zone_id)
  )`.execute(db);
  // Carry existing edit and Commit grants across a rolling upgrade, including inherited roles.
  await sql`do $$ declare permission record; principal text; begin
    for permission in select distinct c.relname, a.grantee, a.privilege_type from pg_class c,
      lateral aclexplode(c.relacl) a where c.oid in ('object_operation'::regclass,'version_commit'::regclass)
      and a.grantee <> c.relowner and (a.privilege_type='INSERT'
        or (c.oid='object_operation'::regclass and a.privilege_type='SELECT'))
    loop
      principal := case when permission.grantee=0 then 'public' else quote_ident(pg_get_userbyid(permission.grantee)) end;
      if permission.relname='object_operation' then
        execute format('grant %s on zone_operation,zone_pin_revision to %s', permission.privilege_type,principal);
      else
        execute format('grant insert on deployed_state to %s',principal);
      end if;
    end loop;
  end $$`.execute(db);
  // A schema-009 Preview worker cannot replay Zone operations. Keep its request pending
  // so a current worker can finish it even when the legacy Preview appeared ready.
  await sql`alter table change_set_preview add column read_zone_operations boolean not null default false`.execute(
    db,
  );
  await sql`create function require_zone_preview() returns trigger language plpgsql as $$
    begin
      if not new.read_zone_operations and exists (select 1 from zone_operation o
        where o.set_id=new.set_id and o.revision<=new.revision) then
        raise exception 'Preview worker skipped Zone operations';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger preview_reads_zone_operations before insert on change_set_preview
    for each row execute function require_zone_preview()`.execute(db);
  // A schema-009 replica can still serve existing drafts during rollout. It cannot publish
  // an onboarding it skipped during replay, including onboarding without a DNS Rule.
  await sql`create function require_onboarded_zone() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from zone_operation o where o.set_id=new.set_id and o.verb='onboard'
        and not exists (select 1 from rule_base_value v where v.kind='zone' and v.id=o.zone_id
          and v.first_version<=new.number and (v.end_version is null or v.end_version>new.number))) then
        raise exception 'Version omitted an onboarded Zone';
      end if;
      return null;
    end $$`.execute(db);
  await sql`create constraint trigger version_contains_onboarded_zones after insert on version_commit
    deferrable initially deferred for each row execute function require_onboarded_zone()`.execute(
    db,
  );
  // Existing observations have no DNS or NSG name inventory. Keep them readable while refreshing.
  await sql`update network_observation set next_read_at=now() where snapshot is not null`.execute(
    db,
  );
}
