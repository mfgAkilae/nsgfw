import { sql, type Kysely } from "kysely";
import {
  targetMembership,
  type ManagedAsgState,
  type MemberNic,
  type ResourceWrite,
} from "@nsgfw/engine";
import type { ArmBaseline, ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { workloadCatalog } from "./managed-asg.js";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";

export const memberWriteKinds = ["createAsg", "deleteAsg", "updateNic"];
const key = (id: string) => id.toLowerCase();
export type DeployedNic = MemberNic;

export type DeployedMemberRow = { arm_state?: ArmTarget | null } & (
  { kind: "asg"; value: ManagedAsgState } | { kind: "nic"; value: DeployedNic }
);

const marker = "nsgfw-managed-by";
/** An ASG adopted in place counts as deployed with its members, but its
 * first Deployment still writes the marker onto it (ADR 0006). */
function adoptedAsg(row: DeployedMemberRow) {
  return (
    row.kind === "asg" &&
    row.arm_state?.kind === "asg" &&
    typeof row.arm_state.tags[marker] !== "string"
  );
}

/** The Managed ASGs and IPv4 memberships the tool has confirmed (ADR 0024).
 * A network interface row without Managed ASGs only records its last leave. */
export function confirmedMembership(rows: readonly DeployedMemberRow[]) {
  return {
    asgs: rows.flatMap((r) => (r.kind === "asg" ? [r.value] : [])),
    members: rows.flatMap((r) =>
      r.kind === "nic" && r.value.asgs.length ? [r.value] : [],
    ),
    adopted: rows.flatMap((r) =>
      r.kind === "asg" && r.arm_state && adoptedAsg(r)
        ? [{ value: r.value, baseline: r.arm_state }]
        : [],
    ),
  };
}

export async function deployedMembership(db: Kysely<Database>, tenant: string) {
  const { rows } =
    await sql<DeployedMemberRow>`select d.kind,d.value,d.arm_state from deployed_member d
    join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} order by d.kind,d.resource_id`.execute(db);
  return confirmedMembership(rows);
}

/** ADR 0006: an ASG adopted in place already holds its IPv4 members. Before
 * the first Deployment plans it, seed it and them as Deployed, so it neither
 * creates the ASG nor joins those members again. An ASG counts as adopted when
 * a pin of the Version marks it so, the tool holds no row for it, and the
 * latest inventory shows it untagged with one of the Object's members. The
 * seeded ARM state expects no marker, so the first Deployment checks live
 * that nobody tagged the ASG before it writes the marker. The deployment
 * worker seeds: Commit roles may not write a Deployed ARM state. */
export async function seedAdoptedAsgs(
  db: Kysely<Database>,
  tenant: string,
  version: number,
) {
  const stored = await db
    .selectFrom("version_translation")
    .select("inventory")
    .where("version", "=", version)
    .executeTakeFirst();
  if (!stored) return;
  const entities = await versionEntities(
    db,
    version,
    await ruleBaseIntervals(db),
  )
    .where((eb) =>
      eb.or([
        eb("kind", "=", "zone"),
        eb.and([
          eb("kind", "=", "address"),
          sql<boolean>`value->>'kind'='managedAsg'`,
        ]),
      ]),
    )
    .execute();
  const addresses = entities.flatMap((v) =>
    v.kind === "address" ? [v.value] : [],
  );
  const adoptedInPlace = new Set(
    addresses.flatMap((o) =>
      o.kind === "managedAsg"
        ? o.workloads.flatMap((w) =>
            w.adoptedInPlace && w.managedAsgId ? [key(w.managedAsgId)] : [],
          )
        : [],
    ),
  );
  if (!adoptedInPlace.size) return;
  const target = targetMembership(addresses, stored.inventory);
  if (!target.asgs.length) return;
  const { rows: known } = await sql<{
    id: string;
  }>`select lower(d.resource_id) id from deployed_member d join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} and d.kind='asg' and lower(d.resource_id)=any(${target.asgs.map((a) => key(a.id))}::text[])`.execute(
    db,
  );
  const { rows: arm } = await sql<{
    id: string;
  }>`select id from environment where tenant_id=${tenant} and deployment_mode='ARM'`.execute(
    db,
  );
  const held = new Set(known.map((r) => r.id));
  const armEnvironments = new Set(arm.map((r) => r.id));
  const adopting = target.asgs.filter(
    (a) =>
      adoptedInPlace.has(key(a.id)) &&
      !held.has(key(a.id)) &&
      armEnvironments.has(a.environmentId),
  );
  if (!adopting.length) return;
  const catalog = await workloadCatalog(
    db,
    tenant,
    entities.flatMap((v) => (v.kind === "zone" ? [v.value] : [])),
  );
  for (const asg of adopting) {
    const id = key(asg.id);
    const observed = catalog.asgs.get(id);
    const pinned = new Set(
      target.members.flatMap((m) =>
        m.asgs.some((g) => key(g) === id) ? [key(m.nicId)] : [],
      ),
    );
    if (
      !observed ||
      observed.owner !== undefined ||
      observed.ipv6OnlyMemberIds.length ||
      !observed.dualStackMemberIds ||
      observed.dualStackMemberIds.length ||
      observed.members.some((m) => m.privateEndpoint) ||
      !observed.members.some((m) => pinned.has(key(m.id)))
    )
      continue;
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state)
      values(${asg.environmentId},'asg',${asg.id},${JSON.stringify(asg)}::jsonb,
        ${JSON.stringify({ kind: "asg", location: asg.location, tags: { [marker]: null } })}::jsonb)
      on conflict do nothing`.execute(db);
    for (const member of observed.members) {
      const nicId = key(member.id);
      const pin = target.members.find((m) => key(m.nicId) === nicId);
      const workload = catalog.candidates.get(nicId)?.workload;
      const { rows } = await sql<{
        resource_id: string;
        value: DeployedNic;
        arm_state: Extract<ArmTarget, { kind: "nic" }>;
      }>`select resource_id,value,arm_state from deployed_member where environment_id=${asg.environmentId}
        and kind='nic' and lower(resource_id)=${nicId} for update`.execute(db);
      const [prior] = rows;
      const union = (ids: readonly string[]) =>
        [...new Set([...ids.map(key), id])].sort();
      const value: DeployedNic = {
        nicId,
        environmentId: asg.environmentId,
        vnetId: key(pin?.vnetId ?? workload?.vnetId ?? asg.vnetId),
        ips: member.addresses
          .map((a) => a.address)
          .filter((ip) => !ip.includes(":")),
        asgs: union(prior?.value.asgs ?? []),
        region: pin?.region ?? prior?.value.region ?? asg.location,
      };
      const state = {
        kind: "nic",
        asgs: union(prior?.arm_state.asgs ?? []),
        managed: union(prior?.arm_state.managed ?? []),
      };
      await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
        values(${asg.environmentId},'nic',${prior?.resource_id ?? nicId},${JSON.stringify(value)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state,confirmed_at=excluded.confirmed_at`.execute(
        db,
      );
    }
  }
}

/** Target, Deployed value and dispatch baseline of one membership write.
 * The Managed ASGs of the interface's VNet are compared and written too, so
 * a membership someone added in Azure is Drift at Stage 2 (ADR 0022). An ASG
 * adopted in place is written against its adopted state (ADR 0006). */
export function memberWrite(
  write: ResourceWrite,
  instanceId: string,
  version: number,
  deployed: ReadonlyMap<string, DeployedNic>,
  target: ReadonlyMap<string, DeployedNic>,
  asgs: readonly { id: string; vnetId: string }[] = [],
  adopted: ReadonlyMap<string, ArmBaseline> = new Map(),
) {
  const markers = {
    "nsgfw-managed-by": instanceId,
    "nsgfw-version": String(version),
  };
  if (write.kind === "createAsg" || write.kind === "deleteAsg") {
    const asg = write.asg;
    if (!asg) throw new Error("Missing Managed ASG for " + write.id);
    const state: ArmTarget = {
      kind: "asg",
      location: asg.location,
      tags: { "nsgfw-managed-by": instanceId },
    };
    return write.kind === "createAsg"
      ? {
          environmentId: asg.environmentId,
          region: asg.location,
          target: { ...state, tags: markers } as ArmTarget,
          value: asg,
          // An ASG adopted in place exists already: the write adds the marker.
          baseline: adopted.get(key(asg.id)) ?? null,
        }
      : {
          environmentId: asg.environmentId,
          region: asg.location,
          target: null,
          value: null,
          baseline: adopted.get(key(asg.id)) ?? state,
        };
  }
  const member = write.member;
  if (!member) throw new Error("Missing membership for " + write.id);
  const id = key(member.value.nicId);
  const after = new Set(member.value.asgs.map(key));
  const before = new Set(after);
  for (const asg of member.join) before.delete(key(asg));
  for (const asg of member.leave) before.add(key(asg));
  const local = asgs.flatMap((a) =>
    key(a.vnetId) === key(member.value.vnetId) ? [key(a.id)] : [],
  );
  const managed = [...new Set([...before, ...after, ...local])].sort();
  const region = target.get(id)?.region ?? deployed.get(id)?.region ?? null;
  return {
    environmentId: member.value.environmentId,
    region,
    target: {
      kind: "nic",
      asgs: [...after].sort(),
      managed,
    } as ArmTarget,
    value: { ...member.value, region } satisfies DeployedNic,
    baseline: {
      kind: "nic",
      asgs: [...before].sort(),
      managed,
    } as ArmBaseline,
  };
}

/** Pre-check input of the membership writes a Preview or Commit plans. The
 * second write on a network interface expects the first one's result, so it
 * is checked as the final membership against the Deployed one: both managed
 * sets together, the first write's baseline and the second write's ASGs. */
export function memberPrecheckWrites(
  writes: readonly ResourceWrite[],
  instanceId: string,
  version: number,
  deployed: readonly DeployedNic[],
  target: readonly DeployedNic[],
) {
  const deployedNics = new Map(deployed.map((m) => [key(m.nicId), m]));
  const targetNics = new Map(target.map((m) => [key(m.nicId), m]));
  const planned = new Map(
    writes.flatMap((w) =>
      memberWriteKinds.includes(w.kind)
        ? [
            [
              w.id,
              memberWrite(w, instanceId, version, deployedNics, targetNics),
            ] as const,
          ]
        : [],
    ),
  );
  const result = new Map<
    string,
    {
      environmentId: string;
      region: string | null;
      target: ArmTarget | null;
      previous: ArmBaseline | null;
    }
  >();
  for (const [id, member] of planned) {
    const first = id.startsWith("nic2:")
      ? planned.get("nic1:" + id.slice(5))
      : undefined;
    const { environmentId, region, target, baseline } = member;
    const previous = first?.baseline;
    if (target?.kind === "nic" && previous?.kind === "nic") {
      const managed = [
        ...new Set([...previous.managed, ...target.managed]),
      ].sort();
      result.set(id, {
        environmentId,
        region,
        target: { ...target, managed },
        previous: { ...previous, managed },
      });
    } else
      result.set(id, { environmentId, region, target, previous: baseline });
  }
  return result;
}
