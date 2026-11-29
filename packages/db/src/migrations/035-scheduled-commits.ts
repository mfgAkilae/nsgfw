import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // The immutable worker result is shared across Approvals of the same revision.
  // Existing Approvals already carry its composite key.
  await sql`create table approved_preview (
    set_id uuid not null, revision integer not null, digest text not null,
    result jsonb not null, primary key(set_id,revision,digest),
    foreign key(set_id,revision) references change_set_preview(set_id,revision)
  )`.execute(db);
  await sql`alter table change_set_approval
    add foreign key(set_id,revision) references change_set_preview(set_id,revision),
    add column seen jsonb,add column preview_digest text,
    add foreign key(set_id,revision,preview_digest) references approved_preview(set_id,revision,digest)`.execute(
    db,
  );
  await sql`create table scheduled_commit (
    set_id uuid primary key references change_set,
    id uuid unique not null default gen_random_uuid(),
    due_at timestamptz not null,
    actor_id text not null, actor_name text not null,
    actor_kind text not null check(actor_kind in ('user','servicePrincipal')),
    description text not null, ticket text not null,
    handover_id uuid, path_confirmation jsonb
  )`.execute(db);
  await sql`create index scheduled_commit_due on scheduled_commit(due_at)`.execute(
    db,
  );
  await sql`create table scheduled_commit_notice (
    schedule_id uuid not null, recipient text not null, set_id uuid not null references change_set,
    reason text not null, occurred_at timestamptz not null default clock_timestamp(),
    primary key(schedule_id,recipient)
  )`.execute(db);
  await sql`create index scheduled_commit_notice_recipient on scheduled_commit_notice(recipient,occurred_at desc)`.execute(
    db,
  );
  // Also fence pre-035 writers. Folder edits retain the schedule exactly when
  // the 034 review trigger retains the Approval.
  await sql`create function maintain_commit_schedule() returns trigger language plpgsql as $$
    begin
      if tg_table_name='version_commit' then delete from scheduled_commit where set_id=new.set_id;
      elsif tg_table_name='change_set_submission' then delete from scheduled_commit where set_id=old.set_id;
      elsif new.discarded or (new.revision<>old.revision and new.base_version=old.base_version
        and current_setting('nsgfw.refresh_review',true) is distinct from 'yes'
        and current_setting('nsgfw.folder_layout_edit',true) is distinct from new.id::text)
        then delete from scheduled_commit where set_id=new.id;
      elsif (old.description,old.ticket) is distinct from (new.description,new.ticket) then
        update scheduled_commit set description=case when new.description<>old.description then new.description else description end,
          ticket=case when new.ticket<>old.ticket then new.ticket else ticket end, id=gen_random_uuid() where set_id=new.id;
      end if;
      return null;
    end $$`.execute(db);
  await sql`create trigger maintain_commit_schedule after update of revision,discarded,description,ticket on change_set
    for each row execute function maintain_commit_schedule()`.execute(db);
  await sql`create trigger maintain_commit_schedule after insert on version_commit for each row execute function maintain_commit_schedule()`.execute(
    db,
  );
  await sql`create trigger maintain_commit_schedule after delete on change_set_submission for each row execute function maintain_commit_schedule()`.execute(
    db,
  );
  // An older publisher compares the 029 traffic artifact only. Once a
  // new Approval exists, its Rebase must use the complete NSG rule content.
  await sql`create function require_approved_preview_publisher() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.approved_preview_publication',true) is distinct from new.set_id::text
        and exists(select from change_set_approval a join change_set s on s.id=a.set_id
          where a.preview_digest is not null and a.invalidated_at is null and not s.discarded
          and not exists(select from version_commit v where v.set_id=s.id)) then
        raise exception 'Publication requires a worker that compares approved Previews';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger require_approved_preview_publisher before insert on version_commit
    for each row execute function require_approved_preview_publisher()`.execute(
    db,
  );
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name,a.privilege_type
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='change_set_coeditor'::regclass
      and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      if principal.privilege_type='SELECT' then
        execute format('grant select on approved_preview,scheduled_commit,scheduled_commit_notice to %s',principal.name);
      else
        execute format('grant select,insert on approved_preview to %s',principal.name);
        execute format('grant select,insert,update,delete on scheduled_commit to %s',principal.name);
        execute format('grant select,insert on scheduled_commit_notice to %s',principal.name);
      end if;
    end loop;
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='version_commit'::regclass and a.privilege_type='INSERT' and a.grantee<>c.relowner
    loop
      execute format('grant select,delete on scheduled_commit to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
