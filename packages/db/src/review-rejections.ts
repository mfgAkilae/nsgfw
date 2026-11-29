import { sql, type Kysely } from "kysely";
import { hasRole, scopePath, type AccessGrant } from "@nsgfw/model/access";
import { scopeNodes } from "./access.js";
import { contributions, participant } from "./change-sets.js";
import type { Database } from "./index.js";

export async function visibleRejections(
  db: Kysely<Database>,
  person: { tenant: string; id: string },
  grants: AccessGrant[],
  setId?: string,
) {
  if (!hasRole(grants, "editor")) return [];
  const { rows } = await sql<{
    id: string;
    revision: number;
    reason: string;
    scopes: string[];
  }>`select s.id,s.revision,decision.reason,decision.scopes from change_set s
    cross join lateral (
      select action,reason,scopes from audit_entry
      where "setId"=s.id and "tenantId"=s.tenant_id and kind='changeSets'
      and action in ('reject','submit') and result='success'
      order by id desc limit 1
    ) decision
    where ${participant(person)} and not s.discarded
      and (${setId ?? null}::uuid is null or s.id=${setId ?? null}::uuid)
      and decision.action='reject'
      and not exists(select from version_commit v where v.set_id=s.id)
      and not exists(select from change_set_submission u where u.set_id=s.id and u.revision=s.revision)
      and exists(select from (${contributions(sql.ref("s.id"))}) authored where lower(author_id)=lower(${person.id}))
    order by s.id`.execute(db);
  if (!rows.length) return [];
  const nodes = await scopeNodes(db, person.tenant);
  // One free-form comment can discuss every Zone recorded on the decision.
  return rows.filter((row) =>
    row.scopes.every((scope) => {
      const path = scopePath(nodes, scope);
      return path.length > 0 && hasRole(grants, "viewer", path);
    }),
  );
}
