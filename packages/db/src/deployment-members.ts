import { sql, type Kysely } from "kysely";
import type { ManagedAsgState, MemberNic, ResourceWrite } from "@nsgfw/engine";
import type { ArmBaseline, ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";

export const memberWriteKinds = ["createAsg", "deleteAsg", "updateNic"];
const key = (id: string) => id.toLowerCase();
export type DeployedNic = MemberNic;

export type DeployedMemberRow =
  { kind: "asg"; value: ManagedAsgState } | { kind: "nic"; value: DeployedNic };

/** The Managed ASGs and IPv4 memberships the tool has confirmed (ADR 0024).
 * A network interface row without Managed ASGs only records its last leave. */
export function confirmedMembership(rows: readonly DeployedMemberRow[]) {
  return {
    asgs: rows.flatMap((r) => (r.kind === "asg" ? [r.value] : [])),
    members: rows.flatMap((r) =>
      r.kind === "nic" && r.value.asgs.length ? [r.value] : [],
    ),
  };
}

export async function deployedMembership(db: Kysely<Database>, tenant: string) {
  const { rows } =
    await sql<DeployedMemberRow>`select d.kind,d.value from deployed_member d
    join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} order by d.kind,d.resource_id`.execute(db);
  return confirmedMembership(rows);
}

/** Target, Deployed value and dispatch baseline of one membership write. */
export function memberWrite(
  write: ResourceWrite,
  instanceId: string,
  version: number,
  deployed: ReadonlyMap<string, DeployedNic>,
  target: ReadonlyMap<string, DeployedNic>,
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
          baseline: null,
        }
      : {
          environmentId: asg.environmentId,
          region: asg.location,
          target: null,
          value: null,
          baseline: state as ArmBaseline,
        };
  }
  const member = write.member;
  if (!member) throw new Error("Missing membership for " + write.id);
  const id = key(member.value.nicId);
  const after = new Set(member.value.asgs.map(key));
  const before = new Set(after);
  for (const asg of member.join) before.delete(key(asg));
  for (const asg of member.leave) before.add(key(asg));
  const managed = [...new Set([...before, ...after])].sort();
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
