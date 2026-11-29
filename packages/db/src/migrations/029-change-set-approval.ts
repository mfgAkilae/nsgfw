import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Browser and bearer directory observations describe the same Entra principal.
  // A completed browser lookup supersedes an older observation and fences a
  // bearer lookup already in flight. Logout only removes the browser session.
  await sql`create function retain_directory_membership() returns trigger language plpgsql as $$
    begin
      if new.group_checked_at is null or not pg_input_is_valid(new.object_id,'uuid') then return new; end if;
      insert into bearer_membership(tenant_id,object_id) values(new.tenant_id,new.object_id::uuid) on conflict do nothing;
      update bearer_membership set groups=case when checked_at=new.group_checked_at and groups is distinct from new.group_ids then null else new.group_ids end,
        checked_at=new.group_checked_at,refresh_until=null
        where tenant_id=new.tenant_id and object_id=new.object_id::uuid and (checked_at is null or checked_at<=new.group_checked_at);
      return new;
    end $$`.execute(db);
  await sql`create trigger retain_directory_membership after insert or update of group_checked_at,group_ids on auth_session
    for each row execute function retain_directory_membership()`.execute(db);
  await sql`update auth_session set group_checked_at=group_checked_at where group_checked_at>=clock_timestamp()-interval '15 minutes'`.execute(
    db,
  );
  await sql`create table scope_approval_level (
    tenant_id text not null,
    scope text not null check (scope <> 'instance'),
    level text not null check (level in ('none','approver','four-eyes')),
    primary key (tenant_id,scope)
  )`.execute(db);
  // A pre-029 API checks only the Instance default. Fence its Commit when
  // a scoped override could tighten that default during a rolling upgrade.
  await sql`create function require_scoped_approval_publisher() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.reviewed_publication',true) is distinct from new.set_id::text
        and new.actor_id is distinct from 'tool:rule-expiry' and exists(
          select 1 from change_set s join scope_approval_level p on p.tenant_id=s.tenant_id
          where s.id=new.set_id and p.level<>'none'
        ) then raise exception 'Commit requires a publisher that checks scoped Approvals'; end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger require_scoped_approval_publisher before insert on version_commit
    for each row execute function require_scoped_approval_publisher()`.execute(
    db,
  );
  await sql`create table change_set_submission (
    set_id uuid primary key references change_set(id),
    revision integer not null,
    policy_review jsonb,
    policy_pending boolean not null default false,
    submitted_by text not null,
    submitted_at timestamptz not null default clock_timestamp()
  )`.execute(db);
  await sql`with pending as (update change_set s set description='Disable expired deny Rule '||a.rule_id
    from rule_expiry_action a join rule_base_value r on r.kind='rule' and r.id=a.rule_id and r.first_version=a.rule_version and r.end_version is null
    where a.set_id=s.id and a.tenant_id=s.tenant_id and s.owner_id='tool:rule-expiry' and not s.discarded
      and r.value->>'action'='deny' and not exists(select from version_commit v where v.set_id=s.id)
    returning s.id,s.revision,s.owner_id)
    insert into change_set_submission(set_id,revision,submitted_by,policy_pending) select id,revision,owner_id,true from pending`.execute(
    db,
  );
  // Keep the reviewed content after withdrawal, rebase or commit.
  await sql`create table change_set_approval (
    id bigint generated always as identity primary key,
    set_id uuid not null references change_set(id),
    revision integer not null,
    scope text not null,
    approver_id text not null,
    artifact jsonb not null,
    approved_at timestamptz not null default clock_timestamp(),
    invalidated_at timestamptz
  )`.execute(db);
  await sql`create unique index change_set_current_approval
    on change_set_approval(set_id,scope,approver_id) where invalidated_at is null`.execute(
    db,
  );
  await sql`create function expire_zone_approval_levels() returns trigger language plpgsql as $$
    begin
      delete from scope_approval_level p using zone_operation o
      where o.set_id=new.set_id and o.revision<=new.revision and o.verb in ('remove','reinstate')
        and p.tenant_id=o.author_tenant and p.scope='zone:'||o.zone_id;
      return new;
    end $$`.execute(db);
  await sql`create trigger expire_zone_approval_levels after insert on version_commit
    for each row execute function expire_zone_approval_levels()`.execute(db);
  await sql`create function update_review_revision() returns trigger language plpgsql as $$
    begin
      if new.revision <> old.revision then
        if new.base_version <> old.base_version or current_setting('nsgfw.refresh_review',true)='yes' then
          update change_set_submission set revision=new.revision,policy_pending=(policy_pending or new.owner_id='tool:rule-expiry') where set_id=new.id and revision=old.revision;
        else
          delete from change_set_submission where set_id=new.id;
          update change_set_approval set invalidated_at=clock_timestamp() where set_id=new.id and invalidated_at is null;
        end if;
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger update_review_revision after update of revision on change_set
    for each row execute function update_review_revision()`.execute(db);
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='change_set_coeditor'::regclass
      and a.grantee<>c.relowner and a.privilege_type='SELECT'
    loop
      execute format('grant select on scope_approval_level,change_set_submission,change_set_approval to %s',principal.name);
    end loop;
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='change_set_coeditor'::regclass
        and a.grantee<>c.relowner and a.privilege_type='INSERT'
    loop
      execute format('grant select,update(refresh_until) on bearer_membership to %s',principal.name);
      execute format('grant select,insert,delete,update(level) on scope_approval_level to %s',principal.name);
      execute format('grant select,insert,delete,update(revision,submitted_by,submitted_at,policy_pending,policy_review) on change_set_submission to %s',principal.name);
      execute format('grant select,insert,update(invalidated_at) on change_set_approval to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
