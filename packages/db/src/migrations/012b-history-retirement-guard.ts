import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Existing runtime roles also need to replay history operations after upgrade.
  await sql`do $$ declare permission record; principal text; begin
    for permission in select distinct a.grantee, a.privilege_type from pg_class c,
      lateral aclexplode(c.relacl) a where c.oid='object_operation'::regclass
      and a.grantee <> c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      principal := case when permission.grantee=0 then 'public' else quote_ident(pg_get_userbyid(permission.grantee)) end;
      execute format('grant %s on internal_space_operation to %s',permission.privilege_type,principal);
    end loop;
  end $$`.execute(db);
  await sql`alter table change_set_preview add column read_history_operations boolean not null default false`.execute(
    db,
  );
  await sql`create function require_history_preview() returns trigger language plpgsql as $$
    begin
      if not new.read_history_operations and (
        exists (select 1 from zone_operation where set_id=new.set_id and revision<=new.revision and verb<>'onboard')
        or exists (select 1 from internal_space_operation where set_id=new.set_id and revision<=new.revision)
        or exists (select 1 from change_set s join version_fact f
          on f.kind='nsg' and f.value ? 'retiredSubnet' and f.first_version<=s.base_version
          and (f.end_version is null or f.end_version>s.base_version) where s.id=new.set_id)
      ) then raise exception 'Preview worker skipped Version history'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger preview_reads_history before insert on change_set_preview
    for each row execute function require_history_preview()`.execute(db);

  // An older publisher can still serve a Rule-only history draft. Check the
  // values becoming effective, including when its Preview predates midnight.
  await sql`create function require_current_rule_expiry() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from rule_base_value r where r.kind='rule' and r.first_version=new.number
        and r.value->>'enabled'='true' and r.value->>'expiryDate' < to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD')
        and exists (select 1 from rule_operation op where op.set_id=new.set_id and op.revision<=new.revision
          and op.rule_id=r.id and op.verb in ('create','edit')))
      then raise exception 'Version contains an expired enabled Rule'; end if;
      return null;
    end $$`.execute(db);
  await sql`create constraint trigger version_checks_rule_expiry after insert on version_commit
    deferrable initially deferred for each row execute function require_current_rule_expiry()`.execute(
    db,
  );

  // A pre-history publisher may compare two equally incomplete Previews.
  // Verify the actual intervals it leaves, even on a later, Rule-only Commit.
  await sql`create function preserve_retired_nsgs() returns trigger language plpgsql as $$
    begin
      if exists (
        with retired as (
          select f.id,f.value from version_fact f join change_set s on s.id=new.set_id
          where f.kind='nsg' and f.value ? 'retiredSubnet' and f.first_version<=s.base_version
            and (f.end_version is null or f.end_version>s.base_version)
        ), changed as (
          select f.* from version_fact f where f.end_version=new.number or f.first_version=new.number
        )
        select 1 from retired r where exists (select 1 from changed f where
            (f.kind='nsg' and f.id=r.id)
            or (f.kind='nsgRule' and f.value->>'nsg'=r.id)
            or (f.kind='usage' and f.id=r.id and not exists (
              select 1 from version_fact u where u.kind='usage' and u.id=r.id and u.end_version is null)))
          and not exists (
            select 1 from zone_operation o join rule_base_value z on z.kind='zone' and z.id=o.zone_id
              and z.first_version<=new.number and (z.end_version is null or z.end_version>new.number)
            join version_fact active on active.kind='nsg' and lower(active.id)=lower(r.id)
              and active.first_version<=new.number and (active.end_version is null or active.end_version>new.number)
              and not active.value ? 'retiredSubnet' and active.value->>'zoneId'=z.id
            where o.set_id=new.set_id and o.revision<=new.revision and o.verb in ('onboard','reinstate')
              and lower(z.value->>'managedNsgId')=lower(r.id)
              and lower(z.value->>'subnetId')=lower(r.value->'retiredSubnet'->>'id')
          )
      ) then raise exception 'Version changed an untouched Retired NSG'; end if;
      return null;
    end $$`.execute(db);
  await sql`create constraint trigger version_preserves_retired_nsgs after insert on version_commit
    deferrable initially deferred for each row execute function preserve_retired_nsgs()`.execute(
    db,
  );
}
