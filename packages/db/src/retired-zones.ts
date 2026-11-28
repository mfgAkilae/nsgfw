import { sql, type Kysely } from "kysely";
import type {
  NetworkObservation,
  ObservedSubnet,
} from "@nsgfw/model/inventory";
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

// The committed pair owns this resource even before an inventory read sees
// its association. An attachment elsewhere or a different NSG on this subnet
// needs reconciliation before the Zone can use the pair again.
export function canReuseRetiredNsg(
  zone: Zone,
  subnet: ObservedSubnet,
  observed: NetworkObservation,
) {
  const id = zone.managedNsgId.toLowerCase();
  return (
    zone.subnetId.toLowerCase() === subnet.id.toLowerCase() &&
    zone.vnetId.toLowerCase() === subnet.vnetId.toLowerCase() &&
    (!subnet.nsgId || subnet.nsgId.toLowerCase() === id) &&
    !observed.nsgs?.some(
      (nsg) =>
        nsg.id.toLowerCase() === id &&
        (nsg.nicIds.length > 0 ||
          nsg.subnetIds.some(
            (other) => other.toLowerCase() !== subnet.id.toLowerCase(),
          )),
    ) &&
    !observed.subnets.some(
      (other) =>
        other.id.toLowerCase() !== subnet.id.toLowerCase() &&
        other.nsgId?.toLowerCase() === id,
    )
  );
}
