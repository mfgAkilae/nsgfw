import { hasRole, type AccessRole } from "@nsgfw/model/access";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";
import { lockDraftPublication } from "./effective-operations.js";

type Db = Kysely<Database>;
type ZoneIdentity = { id: string; environmentId: string; vnetId: string };

export async function coverageAccess(
  db: Db,
  tenant: string,
  actor: AccessActor,
  write = false,
) {
  await lockAccess(db);
  const grants = await sessionGrants(db, tenant, actor);
  // Follow the edit/Commit lock order. A response sees one personal revision,
  // one committed hierarchy and the assignments that apply to both.
  const preferences = db
    .selectFrom("user_preferences")
    .select("object_id")
    .where("tenant_id", "=", tenant)
    .where("object_id", "=", actor.id);
  await (
    write ? preferences.forUpdate() : preferences.forShare()
  ).executeTakeFirst();
  await lockDraftPublication(db);
  const instance = hasRole(grants, "viewer", ["instance"]);
  return {
    grants,
    instance,
    canReadZone: (zone: ZoneIdentity) => {
      if (instance) return true;
      // The Zone records its own parents. The same ID can have another parent
      // on the other side of a Version difference or in a retained Preview.
      const vnet = zone.vnetId.toLowerCase();
      const path = [
        "zone:" + zone.id,
        "vnet:" + vnet,
        "environment:" + zone.environmentId,
      ];
      const subscription = /^\/subscriptions\/([^/]+)\//.exec(vnet)?.[1];
      if (subscription) path.push("subscription:" + subscription);
      return hasRole(grants, "viewer", path);
    },
  };
}

export type CoverageAccess = Awaited<ReturnType<typeof coverageAccess>>;

export function scopedRead<T>(
  db: Db,
  tenant: string,
  actor: AccessActor,
  required: AccessRole | "instance",
  read: (trx: Db, access: CoverageAccess) => Promise<T>,
) {
  return db.transaction().execute(async (trx) => {
    const access = await coverageAccess(trx, tenant, actor);
    if (
      required === "instance"
        ? !access.instance
        : !hasRole(access.grants, required)
    )
      return { status: 403 } as const;
    const body = await read(trx, access);
    return body === undefined
      ? ({ status: 404 } as const)
      : ({ status: 200, body } as const);
  });
}

/** Only published edits establish authorship beyond the personal Change set.
 * A later creation can reuse a deleted ID and starts a new Rule's authorship. */
export async function authoredRules(
  db: Db,
  tenant: string,
  actor: string,
  version: number,
) {
  const { rows } = await sql<{
    rule_id: string;
  }>`select distinct o.rule_id from rule_operation o
    join version_commit c on c.set_id=o.set_id and o.revision<=c.revision
    where c.number<=${version} and o.author_tenant=${tenant} and o.author_id=${actor} and o.verb in ('create','edit')
    and not exists (select 1 from rule_operation n join version_commit later on n.set_id=later.set_id
      and n.revision<=later.revision where n.rule_id=o.rule_id and n.verb='create'
      and later.number<=${version} and (later.number,n.revision)>(c.number,o.revision))`.execute(
    db,
  );
  return new Set(rows.map((row) => row.rule_id));
}
