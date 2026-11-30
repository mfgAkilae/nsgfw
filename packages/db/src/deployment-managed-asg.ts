import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import {
  addressRange,
  pinnedAsgMembers,
  policyDeltas,
  versionWriteState,
  type PlanPolicy,
  type TranslationSnapshot,
  type WriteState,
} from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { Database } from "./index.js";

export const memberStepsRequired = "Managed ASG member steps required.";

export interface ManagedAsgBoundaryMember {
  nic: string;
  asg: string;
  vnet: string;
  owner: string;
  ips: string[];
  desired: boolean;
}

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
  const members = new Map<string, ManagedAsgBoundaryMember>();
  const put = (m: ManagedAsgBoundaryMember) =>
    members.set(JSON.stringify([m.owner, m.vnet, m.asg, m.nic, m.ips]), m);
  for (const member of prior.rows) put({ ...member, desired: false });
  for (const object of addresses) {
    if (object.kind !== "managedAsg") continue;
    for (const workload of object.workloads) {
      if (workload.kind !== "nic" || !workload.managedAsgId) continue;
      const ips = workload.addresses
        .map((a) => a.address)
        .filter((ip) => !ip.includes(":"))
        .sort();
      if (ips.length)
        put({
          nic: workload.id.toLowerCase(),
          asg: workload.managedAsgId.toLowerCase(),
          owner: workload.environmentId,
          vnet: workload.vnetId.toLowerCase(),
          ips,
          desired: true,
        });
    }
  }
  return Array.from(members.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, m]) => m);
}

/** ADR 0024. Compare effective first-match decisions on both packet axes.
 * An empty local-tag proof leaves unknown Service Tag membership symbolic.
 * An unconfirmed association can see both its old and its desired policy. */
export function managedAsgWriteDependencies(
  deployed: WriteState,
  target: WriteState,
  members: readonly ManagedAsgBoundaryMember[],
  asgs: ReadonlyMap<string, readonly string[]>,
) {
  const result = new Map<string, Set<string>>();
  if (!members.length) return result;
  const indexed = (state: WriteState) =>
    new Map(state.nsgs.map((n) => [n.managedNsgId.toLowerCase(), n]));
  const old = indexed(deployed),
    next = indexed(target);
  const before = new Map(
    deployed.subnets.map((s) => [s.subnetId.toLowerCase(), s]),
  );
  const after = new Map(
    target.subnets.map((s) => [s.subnetId.toLowerCase(), s]),
  );
  const points = members.map((m) => ({
    ...m,
    points: m.ips.map((ip) => addressRange(ip).first),
  }));
  function compare(
    id: string,
    a: PlanPolicy | null | undefined,
    b: PlanPolicy | null | undefined,
    subnet: WriteState["subnets"][number],
    prior: WriteState["subnets"][number] | undefined,
  ) {
    const owners = result.get(id) ?? new Set<string>();
    const remote = points.filter((m) => {
      if (m.vnet !== subnet.vnetId.toLowerCase()) return true;
      owners.add(m.owner);
      return false;
    });
    if (remote.length && !isDeepStrictEqual(a, b)) {
      // Missing policy evidence cannot prove independence. Uncertain tag
      // membership and endpoint filtering admit both cases (a safe bound).
      if (a === undefined || b === undefined) {
        for (const m of remote) owners.add(m.owner);
      } else {
        const prefixes = [...(prior?.prefixes ?? []), ...subnet.prefixes];
        const bypass = (subnet.unfilteredEndpointIps ?? []).filter(
          (ip) => !prior || prior.unfilteredEndpointIps?.includes(ip),
        );
        for (const direction of ["inbound", "outbound"] as const) {
          const unknownAsg = [
            ...(a?.[direction] ?? []),
            ...(b?.[direction] ?? []),
          ].some((row) =>
            (["source", "destination"] as const).some(
              (side) =>
                row[`${side}Partition`]?.[0] === "asg" &&
                row[side].some((group) => !asgs.has(group.toLowerCase())),
            ),
          );
          if (unknownAsg) {
            for (const m of remote) owners.add(m.owner);
            continue;
          }
          const deltas = policyDeltas(
            a,
            b,
            direction,
            prefixes,
            { local: [], asgs, includeLoadBalancer: true },
            bypass,
          );
          for (const { box } of deltas) {
            if (box.family !== "ipv4") continue;
            const ranges = [...box.source, ...box.destination];
            for (const m of remote)
              if (
                m.points.some((ip) =>
                  ranges.some((r) => r.first <= ip && r.last >= ip),
                )
              )
                owners.add(m.owner);
          }
        }
      }
    }
    if (owners.size) result.set(id, owners);
  }
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id),
      b = after.get(id),
      subnet = b ?? a!;
    const from = a?.nsgId?.toLowerCase(),
      to = b?.nsgId?.toLowerCase();
    const previous = from ? old.get(from) : null,
      desired = to ? next.get(to) : null;
    if (from !== to) compare(id, previous, desired, subnet, a);
    for (const nsg of new Set([from, to])) {
      if (!nsg) continue;
      const existing = old.get(nsg),
        wanted = next.get(nsg);
      if (wanted?.managed === false || (!wanted && existing?.managed === false))
        continue;
      if (
        !isDeepStrictEqual(existing?.inbound, wanted?.inbound) ||
        !isDeepStrictEqual(existing?.outbound, wanted?.outbound) ||
        existing?.zoneId !== wanted?.zoneId
      )
        compare(nsg, existing ?? null, wanted ?? null, subnet, a);
    }
  }
  return result;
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
