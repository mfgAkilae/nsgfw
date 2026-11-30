import { sql, type Kysely } from "kysely";
import {
  managedAsgBoundaryMembers,
  managedAsgWriteDependencies,
  pinnedAsgMembers,
  versionWriteState,
  type ManagedAsgBoundaryMember,
  type TranslationSnapshot,
  type WriteState,
} from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { Database } from "./index.js";

export {
  managedAsgWriteDependencies,
  type ManagedAsgBoundaryMember,
} from "@nsgfw/engine";
export const memberStepsRequired = "Managed ASG member steps required.";

// A Version is desired state. Only a future member-step executor can confirm a
// leave. Keep its old IPv4 pins across subsequent commits and supersession.
export async function pendingManagedAsgMembers(
  db: Kysely<Database>,
  addresses: RuleBase["addresses"],
) {
  const prior =
    await sql<ManagedAsgBoundaryMember>`select m.* from version_fact f,
    lateral jsonb_to_recordset(f.value->'members') m(nic text,asg text,vnet text,owner text,ips jsonb,desired boolean)
    where f.kind='managedAsgHold' and f.end_version is null`.execute(db);
  return managedAsgBoundaryMembers(prior.rows, addresses);
}

export async function managedAsgExecutionFacts(
  db: Kysely<Database>,
  snapshot: TranslationSnapshot,
  tenant: string,
) {
  const members = await pendingManagedAsgMembers(db, snapshot.base.addresses);
  if (!members.length) return [];
  const rows = await db
    .selectFrom("deployed_state as d")
    .innerJoin("environment as e", "e.id", "d.environment_id")
    .select(["d.resource_id", "d.environment_id", "d.value"])
    .where("e.tenant_id", "=", tenant)
    .execute();
  const deployed: WriteState = {
    nsgs: rows.flatMap((r) => ("managedNsgId" in r.value ? [r.value] : [])),
    subnets: rows.flatMap((r) => ("subnetId" in r.value ? [r.value] : [])),
  };
  const owners = new Map(
    rows.map((r) => [r.resource_id.toLowerCase(), r.environment_id]),
  );
  for (const zone of snapshot.base.zones) {
    owners.set(zone.subnetId.toLowerCase(), zone.environmentId);
    owners.set(zone.managedNsgId.toLowerCase(), zone.environmentId);
  }
  const asgs = pinnedAsgMembers(snapshot.inventory, snapshot.base.addresses);
  for (const member of members)
    if (!asgs.has(member.asg)) asgs.set(member.asg, []);
  const deps = managedAsgWriteDependencies(
    deployed,
    versionWriteState(snapshot),
    members,
    asgs,
    snapshot.inventory.vnets,
  );
  const holds = new Map<
    string,
    { members: ManagedAsgBoundaryMember[]; resources: string[] }
  >();
  function hold(env: string) {
    const entry = holds.get(env) ?? { members: [], resources: [] };
    holds.set(env, entry);
    return entry;
  }
  for (const member of members) hold(member.owner).members.push(member);
  for (const id of deps.keys()) {
    const env = owners.get(id);
    if (env) hold(env).resources.push(id);
  }
  return Array.from(holds, ([id, value]) => ({
    kind: "managedAsgHold",
    id,
    value: { ...value, resources: value.resources.sort() },
  }));
}
