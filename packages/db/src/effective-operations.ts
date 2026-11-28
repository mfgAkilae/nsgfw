import { sql, type Kysely, type RawBuilder } from "kysely";
import type { Database } from "./index.js";

type Db = Kysely<Database>;

// Rebase archives superseded rows transactionally. These readers yield exactly
// the operations the editor, Preview, publication and Revert must replay.
export function ruleOperations(db: Db, setId: string) {
  return db
    .selectFrom("rule_operation")
    .selectAll()
    .where("set_id", "=", setId)
    .orderBy("revision")
    .execute();
}
export function objectOperations(db: Db, setId: string) {
  return db
    .selectFrom("object_operation")
    .selectAll()
    .where("set_id", "=", setId)
    .orderBy("revision")
    .execute();
}

/** Use in a single-Commit Revert or a lateral join over intervening Versions. */
export function effectiveKeys(
  set: RawBuilder<unknown>,
  revision: RawBuilder<unknown>,
) {
  return sql`select 'rule' as kind,rule_id as id,verb from rule_operation where set_id=${set} and revision<=${revision}
    union all select kind,object_id,verb from object_operation where set_id=${set} and revision<=${revision}
    union all select 'setting','internalAddressSpace','edit' from internal_space_operation where set_id=${set} and revision<=${revision}
    union all select 'zone',zone_id,verb from zone_operation where set_id=${set} and revision<=${revision}`;
}

export function lockDraftPublication(db: Db) {
  return db
    .selectFrom("instance_commit_policy")
    .select("singleton")
    .where("singleton", "=", true)
    .forShare()
    .executeTakeFirstOrThrow();
}

export async function archiveOperations(
  db: Db,
  kind: "rule" | "object" | "zone",
  setId: string,
  version: number,
  revision: number,
  id?: string,
) {
  if (kind === "zone") {
    await sql`with old as (delete from zone_pin_revision where set_id=${setId} and zone_id=${id} returning *)
      insert into superseded_operation(set_id,kind,revision,base_version,superseded_at_revision,operation)
      select set_id,\'zone-pin:\'||zone_id,revision,${version},${revision},to_jsonb(old) from old`.execute(
      db,
    );
  }
  const table = sql.table(kind + "_operation");
  const subset =
    id === undefined ? sql`` : sql`and ${sql.ref(kind + "_id")}=${id}`;
  return sql`with removed as (delete from ${table} where set_id=${setId} ${subset} returning *)
    insert into superseded_operation(set_id,kind,revision,base_version,superseded_at_revision,operation)
    select set_id,${kind},revision,${version},${revision},to_jsonb(removed) from removed`.execute(
    db,
  );
}

export function ownRuleEdits(
  ops: {
    verb: string;
    value: { id: string };
    author_id: string;
    author_tenant: string;
  }[],
  owner: { id: string; tenant: string },
) {
  const edits = new Set<string>();
  for (const op of ops) {
    if (op.verb === "delete") edits.delete(op.value.id);
    else if (
      (op.verb === "create" || op.verb === "edit") &&
      op.author_tenant === owner.tenant &&
      op.author_id === owner.id
    )
      edits.add(op.value.id);
  }
  return edits;
}
