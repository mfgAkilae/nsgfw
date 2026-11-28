import { hasRole, type AccessRole } from "@nsgfw/model/access";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { lockAccess, scopeNodes, sessionGrants, zonePath, type AccessActor } from "./access.js";

type Db = Kysely<Database>;
type ZoneIdentity = { id: string; environmentId: string; vnetId: string };

export async function coverageAccess(db: Db, tenant: string, actor: AccessActor) {
  await lockAccess(db);
  const grants = await sessionGrants(db, tenant, actor);
  const instance = hasRole(grants, "viewer", ["instance"]);
  const nodes = instance ? new Map() : await scopeNodes(db, tenant);
  return {
    grants,
    instance,
    canReadZone: (zone: ZoneIdentity) =>
      instance || hasRole(grants, "viewer", zonePath(nodes, zone.id, zone)),
  };
}

export type CoverageAccess = Awaited<ReturnType<typeof coverageAccess>>;

export function scopedRead<T>(db: Db, tenant: string, actor: AccessActor, required: AccessRole,
  read: (trx: Db, access: CoverageAccess) => Promise<T>) {
  return db.transaction().execute(async trx => {
    const access = await coverageAccess(trx, tenant, actor);
    if (!hasRole(access.grants, required)) return { status: 403 } as const;
    const body = await read(trx, access);
    return body === undefined ? { status: 404 } as const : { status: 200, body } as const;
  });
}

/** Only published edits establish authorship beyond the personal Change set.
 * A later creation can reuse a deleted ID and starts a new Rule's authorship. */
export async function authoredRules(db: Db, tenant: string, actor: string, version: number) {
  const { rows } = await sql<{ rule_id: string }>`select distinct o.rule_id from rule_operation o
    join version_commit c on c.set_id=o.set_id and o.revision<=c.revision
    where c.number<=${version} and o.author_tenant=${tenant} and o.author_id=${actor} and o.verb<>'delete'
    and not exists (select 1 from rule_operation n join version_commit later on n.set_id=later.set_id
      and n.revision<=later.revision where n.rule_id=o.rule_id and n.verb='create'
      and later.number<=${version} and (later.number,n.revision)>(c.number,o.revision))`.execute(db);
  return new Set(rows.map(row => row.rule_id));
}
