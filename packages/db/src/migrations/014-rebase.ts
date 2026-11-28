import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table change_set add column rebase_positions jsonb not null default '[]'`.execute(
    db,
  );
  await sql`create table rebase_conflict (
    id uuid primary key default gen_random_uuid(), set_id uuid not null references change_set,
    kind text not null check(kind in ('rule','object','zone','position')), entity_id text not null,
    peer text not null default '', base_version integer not null references rule_base_version,
    theirs_version integer not null references version_commit(number),
    base jsonb, theirs jsonb, ours jsonb,
    resolved_revision integer, resolution jsonb, resolver_tenant text, resolver_id text,
    foreign key(resolver_tenant,resolver_id) references user_preferences
  )`.execute(db);
  await sql`create unique index open_rebase_conflict on rebase_conflict(set_id,kind,entity_id,peer)
    where resolved_revision is null`.execute(db);
  // During a rolling upgrade older API replicas also have to respect publication.
  await sql`create function check_new_draft_head() returns trigger language plpgsql as $$
    begin
      perform singleton from instance_commit_policy where singleton for share;
      if new.base_version <> (select max(number) from rule_base_version) then
        raise exception 'Draft base Version has changed' using errcode='40001';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger check_new_draft_head before insert on change_set for each row execute function check_new_draft_head()`.execute(
    db,
  );
  await sql`create function check_publication_rebase() returns trigger language plpgsql as $$
    begin
      if exists(select 1 from rebase_conflict where set_id=new.set_id and resolved_revision is null)
        or exists(select 1 from change_set s where not s.discarded and s.base_version<new.number
          and not exists(select 1 from version_commit c where c.set_id=s.id)) then
        raise exception 'Version requires all conflicts resolved and open Change sets rebased' using errcode='40001';
      end if;
      return null;
    end $$`.execute(db);
  await sql`create constraint trigger check_publication_rebase after insert on version_commit deferrable initially deferred for each row execute function check_publication_rebase()`.execute(
    db,
  );
  await sql`create table superseded_operation (
    set_id uuid not null references change_set, kind text not null, revision integer not null,
    base_version integer not null references rule_base_version, superseded_at_revision integer not null,
    operation jsonb not null, primary key(set_id,kind,revision)
  )`.execute(db);
}
