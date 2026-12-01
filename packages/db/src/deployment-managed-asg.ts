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

async function mayReadHolds(db: Kysely<Database>) {
  const access = await sql<{
    allowed: boolean;
  }>`select may_read_managed_asg_holds() as allowed`.execute(db);
  return access.rows[0]?.allowed === true;
}

// A Version is desired state. Keep the old IPv4 pins of a leave across
// subsequent commits until a member step confirms it (ADR 0024). In a
// Terraform Environment, Azure observation of the step's pull request
// confirms it (ADR 0010).
export async function pendingManagedAsgMembers(
  db: Kysely<Database>,
  tenant: string,
  addresses: RuleBase["addresses"],
) {
  if (!(await mayReadHolds(db)))
    return managedAsgBoundaryMembers([], addresses);
  const prior =
    await sql<ManagedAsgBoundaryMember>`select m.* from managed_asg_hold f join environment e on e.id::text=f.id,
    lateral jsonb_to_recordset(f.value->'members') m(nic text,asg text,vnet text,owner text,ips jsonb,desired boolean)
    where e.tenant_id=${tenant} and f.end_version is null and exists(select from deployed_member d
      where d.environment_id=e.id and d.kind='nic' and lower(d.resource_id)=m.nic and d.value->'asgs' ? m.asg)`.execute(
      db,
    );
  return managedAsgBoundaryMembers(prior.rows, addresses);
}

export async function storeManagedAsgHolds(
  db: Kysely<Database>,
  snapshot: TranslationSnapshot,
  tenant: string,
  version: number,
) {
  const members = await pendingManagedAsgMembers(
    db,
    tenant,
    snapshot.base.addresses,
  );
  // Unconfirmed Leaves remain in members. Without members only a 039c
  // worker's fence can remain open. A publisher that cannot read holds
  // leaves them open, and one that finds none needs no hold privileges.
  if (!members.length) {
    if (!(await mayReadHolds(db))) return;
    const { rows: open } = await sql<{
      id: string;
    }>`select h.id from managed_asg_hold h join environment e on e.id::text=h.id
      where h.end_version is null and e.tenant_id=${tenant}`.execute(db);
    if (open.length)
      await sql`update managed_asg_hold set end_version=${version}
        where end_version is null and id=any(${open.map((h) => h.id)}::text[])`.execute(
        db,
      );
    return;
  }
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
  const values = Array.from(holds, ([id, value]) => ({
    id,
    value: { ...value, resources: value.resources.sort() },
  }));
  const wanted = sql`select * from jsonb_to_recordset(${JSON.stringify(values)}::jsonb) as pins(id text,value jsonb)`;
  await sql`with wanted as (${wanted}) update managed_asg_hold h set end_version=${version}
    where h.end_version is null and exists(select from environment e where e.id::text=h.id and e.tenant_id=${tenant})
    and not exists(select from wanted w where w.id=h.id and w.value=h.value)`.execute(
    db,
  );
  await sql`with wanted as (${wanted}) insert into managed_asg_hold(id,first_version,value)
    select w.id,${version},w.value from wanted w where not exists(
      select from managed_asg_hold h where h.id=w.id and h.end_version is null)`.execute(
    db,
  );
}
