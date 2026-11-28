import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table change_set
    add column history_action text check (history_action in ('restore','revert')),
    add column history_version integer references rule_base_version,
    add check ((history_action is null) = (history_version is null))`.execute(
    db,
  );
  await sql`create table internal_space_operation (
    set_id uuid not null, revision integer not null, prefixes text[] not null,
    author_tenant text not null, author_id text not null, primary key(set_id,revision),
    foreign key(set_id,author_tenant,author_id) references change_set(id,tenant_id,owner_id)
  )`.execute(db);
  // The same readers and editors serve Object and Internal address space operations.
  // Carry their existing table grants through migration before a new replica starts.
  await sql`do $$ declare grant_row record; begin
    for grant_row in select a.grantee,a.privilege_type from pg_class c,
      lateral aclexplode(c.relacl) a where c.oid='object_operation'::regclass
      and a.grantee <> c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      execute format('grant %s on internal_space_operation to %s',grant_row.privilege_type,
        case when grant_row.grantee=0 then 'public' else quote_ident(pg_get_userbyid(grant_row.grantee)) end);
    end loop;
  end $$`.execute(db);
  await sql`alter table zone_operation
    drop constraint zone_operation_verb_check,
    add constraint zone_operation_verb_check check (verb in ('onboard','reinstate','edit','remove'))`.execute(
    db,
  );
  // During a rolling upgrade an older worker can compute a Preview with
  // only the operations it understands. Reject partial publication at Commit.
  await sql`create function require_history_operations() returns trigger language plpgsql as $$
    begin
      if exists (
        select 1 from zone_operation o
        left join rule_base_value v on v.kind='zone' and v.id=o.zone_id and v.end_version is null
        where o.set_id=new.set_id and o.revision<=new.revision and (
          (o.verb in ('edit','reinstate') and v.value is distinct from o.value) or
          (o.verb='remove' and (v.id is not null or not exists (
            select 1 from version_fact f where f.kind='nsg' and f.id=o.value->>'managedNsgId'
              and f.end_version is null and f.value->'retiredSubnet'->>'id'=o.value->>'subnetId'
          )))
        )
      ) then raise exception 'Version omitted a Zone history operation'; end if;
      if exists (
        select 1 from (select prefixes from internal_space_operation
          where set_id=new.set_id and revision<=new.revision order by revision desc limit 1) o
        where not exists (select 1 from version_fact f where f.kind='setting' and f.id='internalAddressSpace'
          and f.end_version is null and f.value=to_jsonb(o.prefixes))
      ) then raise exception 'Version omitted an Internal address space operation'; end if;
      return null;
    end $$`.execute(db);
  await sql`create constraint trigger version_contains_history_operations after insert on version_commit
    deferrable initially deferred for each row execute function require_history_operations()`.execute(
    db,
  );
}
