import { sql, type Kysely } from "kysely";
import type { Zone } from "@nsgfw/model";
import type { Database } from "./index.js";

// The translation owns the subnet/NSG pair. The last matching Zone supplies
// its Environment even when the current observation has no subnet entry.
export async function retiredZones(
  db: Kysely<Database>,
  tenant: string,
  version: number,
) {
  return (
    await sql<{ value: Zone }>`
    select z as value from retired_zones_at(${version}) z
    join environment e on e.id::text=z->>'environmentId' and e.tenant_id=${tenant}
  `.execute(db)
  ).rows.map((r) => r.value);
}
