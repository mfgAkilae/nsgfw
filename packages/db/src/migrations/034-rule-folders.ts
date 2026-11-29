import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table rule_base_value drop constraint rule_base_value_kind_check,
    add check(kind in ('rule','placement','folder','address','zone','service','serviceGroup'))`.execute(
    db,
  );
  await sql`create index rule_base_folder_layout on rule_base_value(first_version,end_version)
    where kind='folder' or (kind='placement' and value->>'folderId' is not null)`.execute(
    db,
  );
  await sql`create sequence folder_id_seq`.execute(db);
  // Previous binaries can enter Recovery after migration. Reserve IDs in the
  // database so both the restored audit and previously published IDs stay distinct.
  await sql`create function reserve_folder_ids() returns trigger language plpgsql as $$
    begin
      if new.since is not null and new.since is distinct from old.since then
        perform nextval('folder_id_seq') from generate_series(1,10000);
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger reserve_folder_ids after update of since on instance_recovery
    for each row execute function reserve_folder_ids()`.execute(db);
  await sql`create table folder_operation (
    set_id uuid not null references change_set,
    revision integer not null,
    folder_id text not null,
    name text not null,
    verb text not null check(verb in ('create','edit','move','delete')),
    layout jsonb not null,
    members text[] not null,
    author_id text not null,
    primary key(set_id,revision)
  )`.execute(db);
  await sql`create table closed_folder (
    tenant_id text not null,
    object_id text not null,
    folder_id text not null,
    primary key(tenant_id,object_id,folder_id),
    foreign key(tenant_id,object_id) references user_preferences
  )`.execute(db);
  await sql`create or replace function update_review_revision() returns trigger language plpgsql as $$
    begin
      if new.revision <> old.revision then
        if new.base_version <> old.base_version or current_setting('nsgfw.refresh_review',true)='yes'
          or current_setting('nsgfw.folder_layout_edit',true)=new.id::text then
          update change_set_submission set revision=new.revision,policy_pending=(policy_pending or new.owner_id='tool:rule-expiry') where set_id=new.id and revision=old.revision;
        else
          delete from change_set_submission where set_id=new.id;
          update change_set_approval set invalidated_at=clock_timestamp() where set_id=new.id and invalidated_at is null;
        end if;
      end if;
      return new;
    end $$`.execute(db);
  // A legacy publisher cannot publish a Folder draft or replace published layout.
  await sql`create function require_folder_publisher() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.folder_publication',true) is distinct from new.set_id::text
        and (exists(select from folder_operation where set_id=new.set_id)
          or exists(select from rule_base_value where kind='folder' and end_version is null))
        then raise exception 'Commit requires a publisher that preserves Folders'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger require_folder_publisher before insert on version_commit
    for each row execute function require_folder_publisher()`.execute(db);
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name,a.privilege_type
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='change_set_coeditor'::regclass
      and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      if principal.privilege_type='SELECT' then
        execute format('grant select on folder_operation,closed_folder to %s',principal.name);
      else
        execute format('grant insert on folder_operation,closed_folder to %s',principal.name);
        execute format('grant usage on sequence folder_id_seq to %s',principal.name);
        execute format('grant delete on closed_folder to %s',principal.name);
      end if;
    end loop;
  end $$`.execute(db);
}
