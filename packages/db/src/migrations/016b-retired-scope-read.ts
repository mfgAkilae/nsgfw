import { sql, type Kysely } from "kysely";
import { createAccessScope } from "./013-scope-assignments.js";
import { retiredZoneValues } from "./016-retired-vnet-scopes.js";

export async function up(db: Kysely<unknown>) {
  // A role that can read access_scope need not have SELECT on Version facts.
  // Keep the history query inside the view's existing privilege boundary.
  const current = retiredZoneValues(
    sql`(select max(number) from rule_base_version)`,
  );
  await createAccessScope(
    db,
    sql`
    union all select e.id, lower(z->>'vnetId'), regexp_replace(z->>'vnetId','^.*/','')
    from (${current}) as retired(z)
    join environment e on e.id::text=z->>'environmentId'
  `,
  );
}
