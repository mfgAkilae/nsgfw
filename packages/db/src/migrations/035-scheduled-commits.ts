import { sql, type Kysely } from "kysely";

import {
  armSecurityRules,
  expandPreviewNsgs,
  snapshotPolicy,
  type DraftPreview,
  type ManagedNsg,
  type PolicyRow,
} from "@nsgfw/engine";

// The 034 worker recorded a complete rule delta against a pinned Version.
// Recover the ordered ARM properties without inventing an approver projection.
async function retainLegacyContent(db: Kysely<unknown>) {
  const { rows } = await sql<{
    set_id: string;
    revision: number;
    scope: string;
    result: DraftPreview;
    resource: string | null;
    nsg: ManagedNsg | null;
  }>`select a.set_id,a.revision,a.scope,p.result,z.resource,
      (select n from jsonb_array_elements(v.nsgs) n where a.scope like 'zone:%' and n->>'zoneId'=substr(a.scope,6)) as nsg
    from (select distinct set_id,revision,scope from change_set_approval where invalidated_at is null) a
    join change_set s on s.id=a.set_id
    join change_set_preview p on (p.set_id,p.revision)=(a.set_id,a.revision)
    left join version_translation v on v.version=(p.summary->>'readBaseVersion')::integer
    left join lateral (
      select value->>'managedNsgId' resource from (
        select revision,value from zone_operation where set_id=a.set_id and zone_id=substr(a.scope,6)
        union all select revision,operation->'value' from superseded_operation where set_id=a.set_id and kind='zone'
          and operation->>'zone_id'=substr(a.scope,6) and superseded_at_revision>a.revision
      ) edits where edits.revision<=a.revision order by revision desc limit 1
    ) z on a.scope like 'zone:%'
    where not s.discarded and not exists(select from version_commit c where c.set_id=s.id)`.execute(
    db,
  );
  for (const { set_id, revision, scope, result, nsg, resource } of rows) {
    if (result.status !== "ready") continue;
    const id = resource ?? nsg?.managedNsgId;
    const delta = expandPreviewNsgs(result.preview).find(
      (n) => n.managedNsgId.toLowerCase() === id?.toLowerCase(),
    );
    const adoption = result.imports?.find(
      (i) => "zone:" + i.zoneId === scope && i.disposition === "adopt",
    );
    const baseline = adoption
      ? snapshotPolicy(adoption.snapshot)
      : nsg?.managedNsgId.toLowerCase() === id?.toLowerCase()
        ? nsg
        : null;
    if (!baseline && delta?.kind !== "added" && scope !== "instance") continue;
    const rules = new Map<
      string,
      { direction: "inbound" | "outbound"; rule: PolicyRow }
    >();
    for (const direction of ["inbound", "outbound"] as const)
      for (const rule of baseline?.[direction] ?? [])
        rules.set(rule.name.toLowerCase(), { direction, rule });
    for (const change of delta?.rules ?? []) {
      if ("before" in change)
        rules.delete(change.before.rule.name.toLowerCase());
      if ("after" in change)
        rules.set(change.after.rule.name.toLowerCase(), change.after);
    }
    const policy = {
      managedNsgId: id ?? "",
      inbound: [] as PolicyRow[],
      outbound: [] as PolicyRow[],
    };
    for (const { direction, rule } of rules.values())
      policy[direction].push(rule);
    const content = armSecurityRules(policy).map(({ properties }) =>
      Object.fromEntries(
        Object.entries(properties).filter(([key]) => key !== "priority"),
      ),
    );
    await sql`update change_set_approval set legacy_content=${JSON.stringify(content)}::jsonb
      where set_id=${set_id} and revision=${revision} and scope=${scope} and invalidated_at is null`.execute(
      db,
    );
  }
}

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
    add column legacy_content jsonb,add column seen jsonb,add column preview_digest text,
    add foreign key(set_id,revision,preview_digest) references approved_preview(set_id,revision,digest)`.execute(
    db,
  );
  await retainLegacyContent(db);
  // Keep historical rows untouched. New approvals must come from a reader-aware API.
  await sql`create function require_approval_snapshot() returns trigger language plpgsql as $$
    begin raise exception 'Approval requires a displayed Preview' using errcode='23514'; end $$`.execute(
    db,
  );
  await sql`create trigger approval_requires_snapshot before insert on change_set_approval
    for each row when (new.preview_digest is null or new.seen is null) execute function require_approval_snapshot()`.execute(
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
  // All active Approvals now require full rule comparison, including the
  // legacy content reconstructed above. Preserve earlier handover guards first.
  await sql`create function require_approved_preview_publisher() returns trigger language plpgsql as $$
    begin
      if current_setting('nsgfw.approved_preview_publication',true) is distinct from new.set_id::text
        and exists(select from change_set_approval a join change_set s on s.id=a.set_id
          where a.invalidated_at is null and not s.discarded
          and not exists(select from version_commit v where v.set_id=s.id)) then
        raise exception 'Publication requires a worker that compares approved Previews';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger zz_require_approved_preview_publisher before insert on version_commit
    for each row execute function require_approved_preview_publisher()`.execute(
    db,
  );
  await sql`create function grant_commit_schedule_roles() returns void
    language plpgsql security invoker set search_path from current as $$ declare principal record; begin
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
      from pg_class c join pg_attribute col on col.attrelid=c.oid and col.attname='actor_name'
      cross join lateral (select * from aclexplode(c.relacl) union all select * from aclexplode(col.attacl)) a where c.oid='version_commit'::regclass and a.privilege_type='INSERT' and a.grantee<>c.relowner
    loop
      execute format('grant select,delete,update(id,description,ticket) on scheduled_commit to %s',principal.name);
      execute format('grant select,insert on scheduled_commit_notice to %s',principal.name);
    end loop;
  end $$`.execute(db);
  await sql`revoke all on function grant_commit_schedule_roles() from public`.execute(
    db,
  );
  await sql`select grant_commit_schedule_roles()`.execute(db);
}
