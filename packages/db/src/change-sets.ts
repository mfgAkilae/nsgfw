import { sql, type Kysely, type RawBuilder } from "kysely";
import { hasRole } from "@nsgfw/model/access";
import type { Database } from "./index.js";
import { scopedRead, withCoverage } from "./coverage-access.js";
import { visibleDraftEdits } from "./draft-visibility.js";
import { type AccessActor } from "./access.js";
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
    union all select distinct operation->>'author_id',0 from superseded_operation where set_id=${setId} and operation ? 'author_id'
    union all select "actorId",0 from audit_entry where "setId"=${setId} and action='claimExpiredDeny' and result='success'`;
}

// A layout-only contribution does not make an approver the author of the
// reviewed rule changes or grant the review's expanded Scope projection.
export async function isChangeSetAuthor(
  db: Db,
  setId: string,
  actorId: string,
) {
  const result =
    await sql`select from (${contributions(sql`${setId}::uuid`, false)}) e where lower(author_id)=lower(${actorId}) limit 1`.execute(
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
  options: { target?: string; discard?: boolean } = {},
) {
  const selected = options.discard
    ? open
    : sql`(s.id=${options.target ?? null}::uuid or s.id=(select set_id from current_change_set
      where tenant_id=${person.tenant} and owner_id=${person.id}))`;
  const locked = await sql<{
    id: string;
  }>`select s.id from change_set s where ${participant(person)} and ${selected}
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

export interface DraftEntry {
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
export function listChangeSets(db: Db, person: Person & AccessActor) {
  return scopedRead(
    db,
    person.tenant,
    person,
    "viewer",
    async (trx, access) => {
      const allowShared = hasRole(access.grants, "editor");
      const { token, set } = await selection(trx, person, allowShared);
      const result = await sql<
        DraftEntry & { revision: number }
      >`select s.id,s.owner_id as "ownerId", s.owner_id=${person.id} as owned,
      s.id is not distinct from ${set?.id ?? null}::uuid as current,s.revision,s.base_version as "baseVersion",s.description,s.ticket,
      array(select m.editor_id from change_set_coeditor m where m.set_id=s.id order by m.editor_id) as coeditors,
      stats."editCount", stats.authors from change_set s cross join lateral (
        select coalesce(sum(edits),0)::integer as "editCount", coalesce(jsonb_agg(to_jsonb(counts) order by id),'[]') as authors from
          (select author_id as id,sum(edits)::integer as edits from (${contributions(sql.ref("s.id"))}) e group by author_id) counts
      ) stats where ${participant(person, allowShared)} and ${open} order by current desc,s.id`.execute(
        trx,
      );
      const sets: DraftEntry[] = [];
      for (const { revision, ...entry } of result.rows) {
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
      return { token, sets };
    },
  );
}
type Change =
  | { kind: "new" }
  | { kind: "select"; id: string }
  | { kind: "add" | "remove"; id: string; editor: string }
  | { kind: "details"; id: string; description: string; ticket: string };

export function manageChangeSets(
  db: Db,
  author: Author,
  token: string,
  change: Change,
) {
  return withCoverage(
    { db, tenant: author.tenant, actor: author },
    "draft",
    async (trx, access, record) => {
      if (!hasRole(access.grants, "editor")) return 403;
      const locked = await lockSelection(
        trx,
        author,
        "id" in change ? { target: change.id } : {},
      );
      if ("id" in change && !locked.some((row) => row.id === change.id))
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
              .where(participant(author))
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
        if (target.id !== current.set?.id) return 409;
        if (change.kind === "details") {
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
          if (target.owner_id !== author.id) return 403;
          if (change.editor === author.id.toLowerCase()) return 422;
          if (change.kind === "add") {
            const gate = await sql<{
              enabled: boolean;
            }>`select sharing_enabled as enabled from instance_commit_policy where singleton`.execute(
              trx,
            );
            if (!gate.rows[0]?.enabled) return 409;
            const result =
              await sql`insert into change_set_coeditor(set_id,tenant_id,editor_id) values(${target.id},${author.tenant},${change.editor})
            on conflict do nothing returning editor_id`.execute(trx);
            if (!result.rows.length) return 204;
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
            (change.kind === "add"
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
