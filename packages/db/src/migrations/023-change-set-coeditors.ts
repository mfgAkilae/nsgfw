import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table instance_commit_policy add column sharing_enabled boolean not null default false`.execute(
    db,
  );
  await sql`alter table change_set add unique(id,tenant_id),
    add column description text not null default '' check(length(description)<=2000),
    add column ticket text not null default '' check(length(ticket)<=256)`.execute(
    db,
  );
  await sql`alter table version_commit add column actor_id text`.execute(db);
  await sql`create table change_set_coeditor (
    set_id uuid not null, tenant_id text not null, editor_id text not null,
    primary key(set_id,editor_id), foreign key(set_id,tenant_id) references change_set(id,tenant_id)
  )`.execute(db);
  await sql`create index coeditor_open_sets on change_set_coeditor(tenant_id,editor_id)`.execute(
    db,
  );
  await sql`create index current_set_participants on current_change_set(set_id) where set_id is not null`.execute(
    db,
  );
  await sql`alter table current_change_set drop constraint current_change_set_set_id_tenant_id_owner_id_fkey,
    add foreign key(set_id,tenant_id) references change_set(id,tenant_id)`.execute(
    db,
  );
  await sql`create function check_selected_participant() returns trigger language plpgsql as $$
    begin
      if not exists(select from change_set s where s.id=new.set_id and s.tenant_id=new.tenant_id and not s.discarded
        and (s.owner_id=new.owner_id or (exists(select from instance_commit_policy where singleton and sharing_enabled) and exists(select from change_set_coeditor m where m.set_id=s.id and m.editor_id=lower(new.owner_id))))) then
        raise exception 'Selected Change set requires membership' using errcode='23503';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger check_selected_participant before insert or update of tenant_id,owner_id,set_id on current_change_set
    for each row when (new.set_id is not null) execute function check_selected_participant()`.execute(
    db,
  );
  // An Edit keeps its original Actor even after removal from the Change set.
  for (const table of [
    "object_operation",
    "zone_operation",
    "internal_space_operation",
  ]) {
    await sql`alter table ${sql.id(table)} drop constraint ${sql.id(table + "_set_id_author_tenant_author_id_fkey")},
      add foreign key(set_id,author_tenant) references change_set(id,tenant_id),
      add foreign key(author_tenant,author_id) references user_preferences`.execute(
      db,
    );
  }
  // Older writers rotate just their own pointer. Keep every participant's
  // review token and selection valid during a rolling upgrade as well.
  await sql`create function invalidate_shared_draft() returns trigger language plpgsql as $$
    begin
      if new.discarded then
        update current_change_set set set_id=null, token=gen_random_uuid() where set_id=new.id;
      elsif new.revision<>old.revision and exists(select from current_change_set where set_id=new.id and owner_id<>new.owner_id) then
        update current_change_set set token=gen_random_uuid() where set_id=new.id;
      end if;
      return null;
    end $$`.execute(db);
  await sql`create trigger invalidate_shared_draft after update of revision,discarded on change_set
    for each row execute function invalidate_shared_draft()`.execute(db);
  await sql`create function record_draft_committer() returns trigger language plpgsql as $$
    begin
      if new.actor_id is null then
        select owner_id into new.actor_id from change_set where id=new.set_id;
        if exists(select from current_change_set c join change_set s on s.id=c.set_id
          where s.id=new.set_id and c.owner_id<>s.owner_id and new.edit_token=('["'||c.token||'",'||s.base_version||']')) then
          raise exception 'Shared Change set requires a publisher that records its Actor' using errcode='40001';
        end if;
      end if;
      update current_change_set set set_id=null,token=gen_random_uuid() where set_id=new.set_id;
      return new;
    end $$`.execute(db);
  await sql`create trigger record_draft_committer before insert on version_commit for each row execute function record_draft_committer()`.execute(
    db,
  );
  // Carry existing API role grants over from the previous schema.
  await sql`do $$ declare permission record; principal text; begin
    for permission in select distinct a.grantee,a.privilege_type from pg_class c,
      lateral aclexplode(c.relacl) a where c.oid='object_operation'::regclass
        and a.grantee<>c.relowner and a.privilege_type in ('SELECT','INSERT')
    loop
      principal := case when permission.grantee=0 then 'public' else quote_ident(pg_get_userbyid(permission.grantee)) end;
      if permission.privilege_type='SELECT' then
        execute format('grant select(sharing_enabled) on instance_commit_policy to %s',principal);
        execute format('grant select on change_set_coeditor to %s',principal);
        execute format('grant select(set_id,actor_id) on version_commit to %s',principal);
        execute format('grant select(set_id,kind,revision,superseded_at_revision,operation) on superseded_operation to %s',principal);
      else execute format('grant insert,delete on change_set_coeditor to %s',principal);
        execute format('grant update(description,ticket) on change_set to %s',principal); end if;
    end loop;
    for permission in select distinct a.grantee,a.privilege_type from pg_attribute c, lateral aclexplode(c.attacl) a
      where c.attrelid='version_commit'::regclass and c.attname='actor_name' and a.privilege_type in ('SELECT','INSERT')
    loop
      principal := case when permission.grantee=0 then 'public' else quote_ident(pg_get_userbyid(permission.grantee)) end;
      execute format('grant %s(actor_id) on version_commit to %s',permission.privilege_type,principal);
    end loop;
  end $$`.execute(db);
}
