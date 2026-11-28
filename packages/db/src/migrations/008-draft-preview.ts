import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table preview_request (
    set_id uuid primary key references change_set,
    revision integer not null, due_at timestamptz not null,
    claim uuid, claim_until timestamptz,
    check ((claim is null) = (claim_until is null))
  )`.execute(db);
  await sql`create index preview_request_due on preview_request(due_at)`.execute(
    db,
  );
  await sql`create table change_set_preview (
    set_id uuid not null references change_set, revision integer not null,
    computed_at timestamptz not null default now(), result jsonb not null, summary jsonb not null,
    primary key(set_id,revision)
  )`.execute(db);
  // Older API replicas can still edit while the new image rolls out.
  // Scheduling from the revision also covers writes from those replicas.
  await sql`create function schedule_draft_preview() returns trigger
    language plpgsql as $$
    begin
      if new.discarded then
        delete from preview_request where set_id=new.id;
      elsif new.revision > 0 then
        insert into preview_request (set_id,revision,due_at)
          values (new.id,new.revision,clock_timestamp()+interval '500 milliseconds')
          on conflict (set_id) do update set revision=excluded.revision,
            due_at=excluded.due_at, claim=null, claim_until=null;
      end if;
      return null;
    end $$`.execute(db);
  await sql`create trigger change_set_schedule_preview
    after insert or update of revision,discarded on change_set
    for each row execute function schedule_draft_preview()`.execute(db);
  await sql`insert into preview_request(set_id,revision,due_at)
    select id,revision,now() from change_set where not discarded and revision > 0`.execute(
    db,
  );
  await sql`create table version_translation (
    version integer primary key references rule_base_version,
    inventory jsonb not null, nsgs jsonb not null, usage jsonb not null, placements jsonb, internal_address_space jsonb
  )`.execute(db);
  await sql`create table deployed_state (
    environment_id uuid not null references environment(id), kind text not null check (kind in ('nsg','subnet')),
    resource_id text not null, value jsonb not null,
    primary key(environment_id,kind,resource_id)
  )`.execute(db);
}
