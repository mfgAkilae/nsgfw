import { sql, type Kysely, type RawBuilder } from "kysely";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import type { Database } from "./index.js";
import { scopedRead, withCoverage } from "./coverage-access.js";
import { visibleDraftEdits } from "./draft-visibility.js";
import { sessionGrants, type AccessActor } from "./access.js";
import { waitingExpiryProposals } from "./rule-expiry.js";
import { validInventoryProposal } from "./inventory-flags.js";
import { inventoryActor } from "./inventory-delta.js";
import { recoveryStatus } from "./instance-recovery.js";
import { loadPreviewSource } from "./draft-previews.js";
import {
  approvalRequirements,
  compileReview,
  submittedReviewReport,
} from "./approval-review.js";
import { changeSetScopes } from "./audit-log.js";

type Db = Kysely<Database>;
type Person = { tenant: string; id: string };
type Author = Person & AccessActor & { name: string };

// The caller supplies the authenticated tenant. An invitation never grants a Role.
export function participant(person: Person, allowShared = true) {
  return sql<boolean>`s.tenant_id=${person.tenant} and (s.owner_id=${person.id}
    or (${allowShared} and exists(select from change_set_coeditor m
      where m.set_id=s.id and m.tenant_id=s.tenant_id and m.editor_id=lower(${person.id}))))`;
}
const open = sql<boolean>`not s.discarded and not exists(select from version_commit v where v.set_id=s.id)`;
const conflict = sql<boolean>`exists(select from rebase_conflict c where c.set_id=s.id and c.resolved_revision is null)`;
const rejected = sql<boolean>`coalesce((select a.action='reject' from audit_entry a
  where a."setId"=s.id and a."tenantId"=s.tenant_id and a.action in ('submit','reject') and a.result='success'
  order by a.id desc limit 1),false)
  and not exists(select from change_set_submission u where u.set_id=s.id and u.revision=s.revision)`;
/** A tool Change set an approver rejected or a Rebase left in conflict. The
 * inbox escalates it to administrators. */
export const escalatedToolSet = sql<boolean>`(${rejected} or ${conflict})`;
// A prepared Revert keeps its human owner on the draft while the tool owns
// publication. A rejected tool submission has no submission row left.
const toolRevert = sql<boolean>`exists(select from emergency_commit e where e.revert_id=s.id and (
  exists(select from change_set_submission u where u.set_id=s.id and u.submitted_by='tool:emergency-revert')
  or (${rejected} and not exists(select from audit_entry a where a."setId"=s.id and a."tenantId"=s.tenant_id
    and a.action='takeOverToolChangeSet' and a.result='success'))
))`;

export function contributions(
  setId: RawBuilder<unknown>,
  includeLayout = true,
) {
  // Superseded operations still establish authorship. Only operations
  // in the current revision contribute to the displayed Edit count.
  return sql`select author_id,1 as edits from rule_operation where set_id=${setId} and (${includeLayout} or not folder_layout)
    union all select 'tool:inventory-adopt',1 from change_set adopted where adopted.id=${setId} and adopted.inventory_adopt is not null
    union all select author_id,1 from folder_operation where set_id=${setId} and ${includeLayout}
    union all select author_id,1 from object_operation where set_id=${setId}
    union all select author_id,1 from zone_operation where set_id=${setId}
    union all select author_id,1 from internal_space_operation where set_id=${setId}
    union all select distinct resolver_id,0 from rebase_conflict where set_id=${setId} and resolver_id is not null
      and (${includeLayout} or kind<>'folder' or peer<>'' or coalesce(ours->>'moved','false')='true')
    union all select distinct operation->>'author_id',0 from superseded_operation where set_id=${setId} and operation ? 'author_id'
      and (${includeLayout} or (kind<>'folder' and coalesce(operation->>'folder_layout','false')<>'true'))
    union all select "actorId",0 from audit_entry where "setId"=${setId} and action in ('claimExpiredDeny','claimInventoryAdopt','takeOverToolChangeSet') and result='success'`;
}

// A layout-only contribution does not make an approver the author of the
// reviewed rule changes or grant the review's expanded Scope projection. It is
// enough to resolve a conflict.
export async function isChangeSetAuthor(
  db: Db,
  setId: string,
  actorId: string,
  includeLayout = false,
) {
  const result =
    await sql`select from (${contributions(sql`${setId}::uuid`, includeLayout)}) e where lower(author_id)=lower(${actorId}) limit 1`.execute(
      db,
    );
  return result.rows.length > 0;
}

// The preference row serializes switches by one person, including the first
// implicit draft. The set row serializes all its editors. Read pointers again
// after taking both locks: another editor may have invalidated their tokens.
// Preview completion holds its request row and needs a key-share lock on the set.
export async function lockSelection(
  db: Db,
  person: Person,
  options: { target?: string; discard?: boolean; revertTarget?: string } = {},
) {
  const selected = options.discard
    ? open
    : sql`(s.id=${options.target ?? null}::uuid or s.id=(select set_id from current_change_set
      where tenant_id=${person.tenant} and owner_id=${person.id}))`;
  // A prepared Revert can also be a person's selected draft. Order its lock
  // with the selection as for ordinary switches. The Inbox claim on older
  // replicas locks the selection first and the tool-owned Inventory proposal second.
  const revertTarget = options.revertTarget
    ? sql`or (s.tenant_id=${person.tenant} and s.id=${options.revertTarget} and ${open}
      and ${toolRevert})`
    : sql``;
  const locked = await sql<{
    id: string;
  }>`select s.id from change_set s where (${participant(person)} and ${selected}) ${revertTarget}
    order by s.id for no key update of s`.execute(db);
  return locked.rows;
}
export async function selection(db: Db, person: Person, allowShared = true) {
  const pointer = await db
    .selectFrom("current_change_set")
    .select(["token", "set_id"])
    .where("tenant_id", "=", person.tenant)
    .where("owner_id", "=", person.id)
    .executeTakeFirst();
  const set = pointer?.set_id
    ? await db
        .selectFrom("change_set as s")
        .selectAll()
        .where("s.id", "=", pointer.set_id)
        .where(participant(person, allowShared))
        .where("discarded", "=", false)
        .executeTakeFirst()
    : undefined;
  const { number: head } = await db
    .selectFrom("rule_base_version")
    .select("number")
    .orderBy("number", "desc")
    .limit(1)
    .executeTakeFirstOrThrow();
  return {
    set,
    head,
    token: JSON.stringify([
      pointer?.token ?? [person.tenant, person.id],
      set?.base_version ?? head,
    ]),
  };
}
export function selectDraft(db: Db, person: Person, setId: string) {
  return db
    .insertInto("current_change_set")
    .values({ tenant_id: person.tenant, owner_id: person.id, set_id: setId })
    .onConflict((c) =>
      c.columns(["tenant_id", "owner_id"]).doUpdateSet((eb) => ({
        set_id: eb.ref("excluded.set_id"),
        token: eb.ref("excluded.token"),
      })),
    )
    .returning("token")
    .executeTakeFirstOrThrow();
}
export async function selectRemainingDraft(db: Db, person: Person) {
  const next = (
    await sql<{
      id: string;
    }>`select s.id from change_set s where ${participant(person)} and ${open}
    order by (s.owner_id=${person.id}) desc,s.id limit 1 for no key update of s skip locked`.execute(
      db,
    )
  ).rows[0];
  if (next) await selectDraft(db, person, next.id);
}

export type SetState =
  | "draft"
  | "submitted"
  | "approved"
  | "rejected"
  | "conflict"
  | "committed"
  | "discarded";
export interface DraftEntry {
  yours: boolean;
  selectable: boolean;
  state: SetState;
  tool: string | null;
  takeOver: "managed" | "expiry" | null;
  canHandOver: boolean;
  canDismiss: boolean;

  id: string;
  ownerId: string;
  coeditors: string[];
  current: boolean;
  owned: boolean;
  baseVersion: number;
  editCount: number;
  authors: { id: string; edits: number }[];
  description: string;
  ticket: string;
}
export function listChangeSets(
  db: Db,
  person: Person & AccessActor,
  all = false,
) {
  return scopedRead(
    db,
    person.tenant,
    person,
    "viewer",
    async (trx, access) => {
      const allowShared = hasRole(access.grants, "editor");
      const { token, set } = await selection(trx, person, allowShared);
      const sharing =
        all &&
        allowShared &&
        (
          await trx
            .selectFrom("instance_commit_policy")
            .select("sharing_enabled")
            .where("singleton", "=", true)
            .executeTakeFirstOrThrow()
        ).sharing_enabled;
      const manageProposals =
        all && allowShared && (await recoveryStatus(trx)).mode === "normal";
      const scopedAdmin =
        hasRole(access.grants, "admin") &&
        !hasRole(access.grants, "admin", ["instance"]);
      const report = all
        ? await submittedReviewReport(trx, person.tenant, person, access, true)
        : undefined;
      const reviews = new Map(report?.reviews.map((row) => [row.id, row]));
      const expiry = new Map(
        (all
          ? await waitingExpiryProposals(
              trx,
              person.tenant,
              access.grants,
              new Set(),
              true,
            )
          : []
        ).map((row) => [row.id, row]),
      );
      const visible = [...new Set([...reviews.keys(), ...expiry.keys()])];
      const result = await sql<
        DraftEntry & { revision: number }
      >`select s.id,s.owner_id as "ownerId", s.owner_id=${person.id} as owned,
      s.id is not distinct from ${set?.id ?? null}::uuid as current,s.revision,s.base_version as "baseVersion",s.description,s.ticket,
      array(select m.editor_id from change_set_coeditor m where m.set_id=s.id order by m.editor_id) as coeditors,
      (${participant(person, allowShared)} or exists(select from (${contributions(sql.ref("s.id"))}) a where a.author_id=${person.id})) as yours,
      (${participant(person, allowShared)} and ${open} and ${allowShared}) as selectable,
      case when s.owner_id like 'tool:%' then s.owner_id
        when ${toolRevert} then 'tool:emergency-revert' end as tool,
      case when s.discarded then 'discarded'
        when exists(select from version_commit v where v.set_id=s.id) then 'committed'
        when ${conflict} then 'conflict'
        when ${rejected} then 'rejected'
        when exists(select from change_set_submission u where (u.set_id,u.revision)=(s.id,s.revision)) then 'submitted'
        else 'draft' end as state,
      stats."editCount", stats.authors from change_set s cross join lateral (
        select coalesce(sum(edits),0)::integer as "editCount", coalesce(jsonb_agg(to_jsonb(counts) order by id),'[]') as authors from
          (select author_id as id,sum(edits)::integer as edits from (${contributions(sql.ref("s.id"))}) e group by author_id) counts
      ) stats where s.tenant_id=${person.tenant}
        and ((not ${all} and ${participant(person, allowShared)} and ${open}) or (${all} and (${access.instance} or ${participant(person, allowShared)}
          or exists(select from (${contributions(sql.ref("s.id"))}) a where a.author_id=${person.id})
          or s.id=any(${visible}::uuid[])
          or ${open}))) order by current desc,s.id`.execute(trx);
      const sets: DraftEntry[] = [];
      for (const { revision, ...entry } of result.rows) {
        const review = reviews.get(entry.id);
        if (entry.state === "submitted")
          entry.state = report?.states.get(entry.id) ?? "submitted";
        const active =
          entry.state !== "committed" && entry.state !== "discarded";
        const managed =
          entry.tool === inventoryActor ||
          entry.tool === "tool:emergency-revert";
        const needsScope =
          scopedAdmin ||
          (!access.instance &&
            (managed || (!entry.yours && !review && !expiry.has(entry.id))));
        const affected =
          all && active && needsScope
            ? await managementScopes(trx, person.tenant, entry.id, revision)
            : [];
        const admin = administers(access.grants, affected);
        const visible = affected.some((r) =>
          hasRole(access.grants, "viewer", r.path),
        );
        if (
          !access.instance &&
          !entry.yours &&
          !review &&
          !expiry.has(entry.id) &&
          !visible
        )
          continue;
        const escalated =
          entry.state === "rejected" || entry.state === "conflict";
        const canManage =
          managed &&
          active &&
          allowShared &&
          (escalated ? admin : access.instance || visible);
        entry.takeOver =
          manageProposals && expiry.has(entry.id)
            ? "expiry"
            : manageProposals &&
                canManage &&
                (entry.tool !== inventoryActor ||
                  (await validInventoryProposal(trx, person.tenant, entry.id)))
              ? "managed"
              : null;
        entry.canDismiss =
          manageProposals &&
          (expiry.get(entry.id)?.canDismiss ?? (canManage && escalated));
        entry.canHandOver =
          active && !entry.tool && sharing && (entry.owned || admin);
        if (!access.instance && entry.editCount > 0) {
          const { visible: edits } = await visibleDraftEdits(
            trx,
            access,
            person,
            {
              id: entry.id,
              base_version: entry.baseVersion,
              revision,
            },
          );
          const counts = new Map<string, number>();
          for (const author of edits.values())
            counts.set(author, (counts.get(author) ?? 0) + 1);
          entry.authors = Array.from(counts, ([id, edits]) => ({
            id,
            edits,
          })).sort((a, b) => a.id.localeCompare(b.id));
          entry.editCount = edits.size;
        } else if (!access.instance) {
          entry.authors = [];
        }
        sets.push(entry);
      }
      return {
        token,
        sets: sets.filter(
          (entry) =>
            entry.current ||
            entry.selectable ||
            (entry.owned &&
              entry.state !== "discarded" &&
              entry.state !== "committed"),
        ),
        ...(all && { all: sets }),
      };
    },
    { currentMembership: all },
  );
}
type Change =
  | { kind: "new" }
  | { kind: "select"; id: string }
  | { kind: "add" | "remove"; id: string; editor: string }
  | { kind: "takeOver"; id: string }
  | { kind: "dismiss"; id: string; reason: string }
  | {
      kind: "handover";
      id: string;
      editor: string;
      expectedOwner: string;
      recipientExists: boolean | undefined;
    }
  | { kind: "details"; id: string; description: string; ticket: string };

export async function managementScopes(
  db: Db,
  tenant: string,
  id: string,
  revision: number,
) {
  const source = await loadPreviewSource(db, { set_id: id, revision });
  const compiled = source && compileReview(source);
  return compiled
    ? approvalRequirements(db, tenant, compiled.draft, compiled.translation)
    : [];
}

export function administers(
  grants: AccessGrant[],
  affected: Awaited<ReturnType<typeof managementScopes>>,
) {
  return (
    hasRole(grants, "admin", ["instance"]) ||
    affected.some(
      (r) => r.scope.startsWith("zone:") && hasRole(grants, "admin", r.path),
    )
  );
}

/** Approvers and admins of its Affected Zones see a Submitted or Approved
 * Change set in the Review. An Open one stays with its participants. */
export async function reviewedChangeSet(
  db: Db,
  tenant: string,
  id: string,
  grants: AccessGrant[],
  lock = false,
) {
  const set = (
    await sql<{
      revision: number;
      token: string;
      summary: { status: string } | null;
    }>`select s.revision,s.xmin::text||':'||u.xmin::text as token,p.summary
      from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
      left join change_set_preview p on (p.set_id,p.revision)=(s.id,s.revision)
      where s.tenant_id=${tenant} and s.id=${id} and not s.discarded ${lock ? sql`for update of s` : sql``}`.execute(
      db,
    )
  ).rows[0];
  if (!set) return;
  const affected = await managementScopes(db, tenant, id, set.revision);
  return affected.some((r) => hasRole(grants, "approver", r.path))
    ? { ...set, affected }
    : undefined;
}

export async function escalatedToolSets(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  if (!hasRole(grants, "admin") || (await recoveryStatus(db)).mode !== "normal")
    return [];
  const { rows } = await sql<{
    id: string;
    revision: number;
    producer: "inventoryAdopt" | "emergencyRevert";
  }>`
    select s.id,s.revision,case when s.owner_id=${inventoryActor} then 'inventoryAdopt'
      else 'emergencyRevert' end as producer
    from change_set s where s.tenant_id=${tenant} and ${open}
      and (s.owner_id=${inventoryActor} or ${toolRevert})
      and (${rejected} or ${conflict}) order by s.id`.execute(db);
  if (hasRole(grants, "admin", ["instance"])) return rows;
  const visible = [];
  for (const row of rows)
    if (
      administers(
        grants,
        await managementScopes(db, tenant, row.id, row.revision),
      )
    )
      visible.push(row);
  return visible;
}

async function manageToolSet(
  trx: Db,
  author: Author,
  token: string,
  id: string,
  dismiss: string | undefined,
  record: Parameters<Parameters<typeof withCoverage>[2]>[2],
) {
  if (dismiss !== undefined && !dismiss.trim()) return 422;
  if ((await recoveryStatus(trx)).mode !== "normal") return 409;
  await lockSelection(trx, author, { revertTarget: id });
  const target = (
    await sql<{ revision: number; inventory: boolean; escalated: boolean }>`
    select s.revision, s.owner_id=${inventoryActor} as inventory,
      (${rejected} or ${conflict}) as escalated
    from change_set s
    where s.tenant_id=${author.tenant} and s.id=${id} and ${open}
      and (s.owner_id=${inventoryActor} or ${toolRevert}) for no key update of s`.execute(
      trx,
    )
  ).rows[0];
  if (!target) return 404;
  const affected = await managementScopes(
    trx,
    author.tenant,
    id,
    target.revision,
  );
  const scope = await sessionGrants(trx, author.tenant, author, true);
  if (!hasRole(scope, "editor")) return 403;
  const visible =
    hasRole(scope, "viewer", ["instance"]) ||
    affected.some((r) => hasRole(scope, "viewer", r.path));
  if (target.escalated ? !administers(scope, affected) : !visible) return 404;
  if ((await selection(trx, author)).token !== token) return 409;
  if (dismiss !== undefined) {
    if (!target.escalated) return 409;
    await trx
      .updateTable("change_set")
      .set({ discarded: true })
      .where("id", "=", id)
      .execute();
  } else {
    if (
      target.inventory &&
      !(await validInventoryProposal(trx, author.tenant, id))
    )
      return 409;
    await trx
      .updateTable("change_set")
      .set({ owner_id: author.id })
      .where("id", "=", id)
      .execute();
    await sql`delete from change_set_coeditor where set_id=${id} and editor_id=lower(${author.id})`.execute(
      trx,
    );
    if (!target.inventory)
      await sql`update change_set_submission set submitted_by=${author.id} where set_id=${id}`.execute(
        trx,
      );
    await sql`update current_change_set set set_id=null, token=gen_random_uuid() where set_id=${id} and owner_id<>${author.id}`.execute(
      trx,
    );
    await selectDraft(trx, author, id);
  }
  record({
    tenantId: author.tenant,
    actorId: author.id,
    actor: author.name,
    kind: "changeSets",
    action:
      dismiss === undefined ? "takeOverToolChangeSet" : "dismissToolChangeSet",
    subject: id,
    setId: id,
    result: "success",
    reason: dismiss?.trim() ?? "Took over a tool Change set",
    scopes: affected.map((r) => r.scope),
  });
  return 204;
}

export function manageChangeSets(
  db: Db,
  author: Author,
  token: string,
  change: Change,
) {
  return withCoverage(
    {
      db,
      tenant: author.tenant,
      actor: author,
      currentMembership:
        change.kind === "handover" ||
        change.kind === "takeOver" ||
        change.kind === "dismiss",
      lockRecovery: change.kind === "takeOver" || change.kind === "dismiss",
    },
    "draft",
    async (trx, access, record) => {
      if (!hasRole(access.grants, "editor")) return 403;
      if (change.kind === "takeOver" || change.kind === "dismiss") {
        if ("kind" in author && author.kind === "servicePrincipal") return 403;
        return manageToolSet(
          trx,
          author,
          token,
          change.id,
          change.kind === "dismiss" ? change.reason : undefined,
          record,
        );
      }
      if (change.kind === "handover")
        await sql`select id from change_set s where s.tenant_id=${author.tenant} and s.id=${change.id} and ${open} for no key update of s`.execute(
          trx,
        );
      const locked =
        change.kind === "handover"
          ? []
          : await lockSelection(
              trx,
              author,
              "id" in change ? { target: change.id } : {},
            );
      if (
        "id" in change &&
        change.kind !== "handover" &&
        !locked.some((row) => row.id === change.id)
      )
        return 404;
      const current = await selection(trx, author);
      if (current.token !== token) return 409;
      const target =
        change.kind === "new"
          ? await trx
              .insertInto("change_set")
              .values({
                tenant_id: author.tenant,
                owner_id: author.id,
                base_version: current.head,
              })
              .returningAll()
              .executeTakeFirstOrThrow()
          : await trx
              .selectFrom("change_set as s")
              .selectAll()
              .where("id", "=", change.id)
              .where(
                change.kind === "handover"
                  ? sql<boolean>`s.tenant_id=${author.tenant} and s.owner_id not like 'tool:%' and not ${toolRevert}`
                  : participant(author),
              )
              .where(open)
              .executeTakeFirst();
      if (!target) return 404;
      let reason: string;
      if (change.kind === "new" || change.kind === "select") {
        if (target.id === current.set?.id) return 204;
        await selectDraft(trx, author, target.id);
        reason =
          change.kind === "new"
            ? "Created a private Change set"
            : "Selected the current Change set";
      } else {
        if (
          change.kind !== "details" &&
          change.kind !== "handover" &&
          target.id !== current.set?.id
        )
          return 409;
        if (change.kind === "details") {
          if (
            target.description === change.description.trim() &&
            target.ticket === change.ticket.trim()
          )
            return 204;
          await trx
            .updateTable("change_set")
            .set({
              description: change.description.trim(),
              ticket: change.ticket.trim(),
            })
            .where("id", "=", target.id)
            .execute();
          reason = "Changed description or ticket reference";
        } else {
          if (change.kind === "handover") {
            const currentGrants = await sessionGrants(
              trx,
              author.tenant,
              author,
              true,
            );
            if (!hasRole(currentGrants, "editor")) return 403;
            const isRetry =
              target.owner_id === change.editor &&
              target.owner_id.toLowerCase() !==
                change.expectedOwner.toLowerCase();
            if (
              target.owner_id !== author.id &&
              !administers(
                currentGrants,
                await managementScopes(
                  trx,
                  author.tenant,
                  target.id,
                  target.revision,
                ),
              )
            ) {
              const formerOwner =
                isRetry &&
                change.expectedOwner.toLowerCase() ===
                  author.id.toLowerCase() &&
                (await trx
                  .selectFrom("change_set as s")
                  .select("id")
                  .where("id", "=", target.id)
                  .where(participant(author))
                  .executeTakeFirst());
              return formerOwner ? 204 : 404;
            }
            if (
              target.owner_id.toLowerCase() !==
              change.expectedOwner.toLowerCase()
            )
              return isRetry ? 204 : 409;
          } else if (target.owner_id !== author.id) return 403;
          if (change.editor === target.owner_id.toLowerCase()) return 422;
          if (change.kind === "add" || change.kind === "handover") {
            const gate = await sql<{
              enabled: boolean;
            }>`select sharing_enabled as enabled from instance_commit_policy where singleton`.execute(
              trx,
            );
            if (!gate.rows[0]?.enabled) return 409;
            if (change.kind === "handover") {
              if (change.recipientExists === undefined) return 503;
              if (!change.recipientExists) return 422;
              await trx
                .insertInto("user_preferences")
                .values({ tenant_id: author.tenant, object_id: change.editor })
                .onConflict((c) =>
                  c.columns(["tenant_id", "object_id"]).doNothing(),
                )
                .execute();
              await sql`insert into change_set_coeditor(set_id,tenant_id,editor_id)
                values (${target.id},${author.tenant},lower(${target.owner_id})) on conflict do nothing`.execute(
                trx,
              );
              await sql`delete from change_set_coeditor where set_id=${target.id} and editor_id=${change.editor}`.execute(
                trx,
              );
              await trx
                .updateTable("change_set")
                .set({ owner_id: change.editor })
                .where("id", "=", target.id)
                .execute();
            } else {
              const result =
                await sql`insert into change_set_coeditor(set_id,tenant_id,editor_id) values(${target.id},${author.tenant},${change.editor})
            on conflict do nothing returning editor_id`.execute(trx);
              if (!result.rows.length) return 204;
            }
          } else {
            const result =
              await sql`delete from change_set_coeditor where set_id=${target.id} and editor_id=${change.editor} returning editor_id`.execute(
                trx,
              );
            if (!result.rows.length) return 204;
            await sql`update current_change_set set set_id=null,token=gen_random_uuid() where set_id=${target.id} and lower(owner_id)=${change.editor}`.execute(
              trx,
            );
          }
          reason =
            (change.kind === "handover"
              ? "Handed over to "
              : change.kind === "add"
                ? "Added co-editor "
                : "Removed co-editor ") + change.editor;
        }
        await sql`update current_change_set set token=gen_random_uuid() where set_id=${target.id}`.execute(
          trx,
        );
      }
      const actions = {
        new: "createChangeSet",
        select: "selectChangeSet",
        add: "addCoeditor",
        remove: "removeCoeditor",
        details: "updateChangeSet",
        handover: "handOverChangeSet",
      };
      record({
        tenantId: author.tenant,
        actorId: author.id,
        actor: author.name,
        kind: "changeSets",
        action: actions[change.kind],
        setId: target.id,
        subject: target.id,
        reason,
        result: "success",
        scopes: await changeSetScopes(trx, target.id),
      });
      return 204;
    },
  );
}
