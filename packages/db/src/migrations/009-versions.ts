import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table instance_commit_policy (
    singleton boolean primary key default true check(singleton),
    approval_level text not null default 'four-eyes'
      check(approval_level in ('none','approver','four-eyes'))
  )`.execute(db);
  await sql`insert into instance_commit_policy default values`.execute(db);
  await sql`create table instance_approval_event (
    id uuid primary key default gen_random_uuid(), recorded_at timestamptz not null default clock_timestamp(),
    tenant_id text not null, actor_id text not null, previous_level text not null, new_level text not null
  )`.execute(db);
  await sql`create table version_commit (
    number integer primary key references rule_base_version,
    set_id uuid not null unique references change_set,
    revision integer not null check(revision > 0),
    edit_token text not null,
    committed_at timestamptz not null default clock_timestamp(),
    actor_name text not null, engine_version text not null,
    description text not null check(length(trim(description)) between 1 and 2000),
    ticket text not null check(length(ticket) <= 256)
  )`.execute(db);
  await sql`create table version_fact (
    kind text not null, id text not null, value jsonb not null,
    first_version integer not null references rule_base_version,
    end_version integer references rule_base_version,
    primary key(kind,id,first_version),
    check(end_version is null or end_version > first_version),
    exclude using gist (entity_key_range(kind,kind,'[]') with &&,
      entity_key_range(id,id,'[]') with &&,
      int4range(first_version,end_version,'[)') with &&)
  )`.execute(db);
  await sql`create index version_fact_open on version_fact(kind,id) where end_version is null`.execute(
    db,
  );
  for (const table of ["rule_base_value", "version_fact"]) {
    await db.schema
      .createIndex(table + "_first")
      .on(table)
      .column("first_version")
      .execute();
    await db.schema
      .createIndex(table + "_end")
      .on(table)
      .column("end_version")
      .where("end_version", "is not", null)
      .execute();
  }
  // Schema 008 readers use this relation during a rolling upgrade. Rebuild the
  // old wire shape from intervals; only pre-009 rows remain full snapshots.
  await sql`alter table version_translation rename to legacy_version_translation`.execute(
    db,
  );
  await sql`create view version_translation as
    select * from legacy_version_translation union all
    select c.number,t.* from version_commit c cross join lateral (
    with facts as materialized (
      select kind,id,value from version_fact where first_version <= c.number and (end_version is null or end_version > c.number)
    ), directions as (
      select value->>'nsg' nsg, value->>'direction' direction,
        jsonb_agg(value->'rule' order by (value->'rule'->>'priority')::integer) rules
      from facts where kind='nsgRule' group by 1,2
    ), ns as (
      select n.id, n.value || jsonb_build_object('inbound',coalesce(i.rules,'[]'::jsonb),
        'outbound',coalesce(o.rules,'[]'::jsonb)) doc from facts n
      left join directions i on (i.nsg,i.direction)=(n.id,'inbound')
      left join directions o on (o.nsg,o.direction)=(n.id,'outbound') where n.kind='nsg'
    ), field_values as (
      select value->>'field' field, jsonb_agg(value->'entry' order by id collate "C") entries
      from facts where kind='inventory' group by 1
    )
    select (select coalesce(jsonb_object_agg(name,coalesce(entries,'[]'::jsonb)),'{}'::jsonb)
        from facts f cross join lateral jsonb_array_elements_text(f.value) as k(name)
        left join field_values on field=name where f.kind='inventoryFields'),
      (select coalesce(jsonb_agg(doc order by id),'[]') from ns),
      (select coalesce(jsonb_agg(value order by id),'[]') from facts where kind='usage'),
      (select coalesce(jsonb_agg(value order by id),'[]') from facts where kind='coverage'),
      (select value from facts where (kind,id)=('setting','internalAddressSpace'))
    ) t(inventory,nsgs,usage,placements,internal_address_space)`.execute(db);
  // Preserve the SELECT grants of installations that upgraded from schema 008.
  await sql`do $$ declare principal oid; begin
    for principal in select distinct a.grantee from pg_class c,
      lateral aclexplode(c.relacl) a where c.oid='legacy_version_translation'::regclass
      and a.privilege_type='SELECT' and a.grantee <> c.relowner
    loop
      execute format('grant select on version_translation to %s',case when principal=0 then 'public'
        else quote_ident(pg_get_userbyid(principal)) end);
    end loop;
  end $$`.execute(db);
}
