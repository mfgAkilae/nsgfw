import { sql, type Kysely } from "kysely";
import type {
  ManagedAsgState,
  NicMembership,
  ResourceWrite,
  TranslationSnapshot,
} from "@nsgfw/engine";
import { managedAsgs } from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { ArmBaseline, ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";

export const memberWriteKinds = ["createAsg", "deleteAsg", "updateNic"];
const key = (id: string) => id.toLowerCase();
export type DeployedNic = NicMembership & { region?: string | null };

/** The Managed ASGs and IPv4 memberships the tool has confirmed (ADR 0024). */
export async function deployedMembership(db: Kysely<Database>, tenant: string) {
  const { rows } = await sql<{
    kind: "asg" | "nic";
    value: ManagedAsgState | DeployedNic;
  }>`select d.kind,d.value from deployed_member d join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} order by d.kind,d.resource_id`.execute(db);
  return {
    asgs: rows.flatMap((r) =>
      r.kind === "asg" ? [r.value as ManagedAsgState] : [],
    ),
    members: rows.flatMap((r) =>
      r.kind === "nic" ? [r.value as DeployedNic] : [],
    ),
  };
}

/** Managed ASGs and memberships of a Version. Private endpoints never join. */
export function targetMembership(
  addresses: RuleBase["addresses"],
  inventory: TranslationSnapshot["inventory"],
) {
  const regions = new Map(
    inventory.subnets?.map((s) => [key(s.id), s.region]) ?? [],
  );
  const asgs: ManagedAsgState[] = [];
  const nics = new Map<string, DeployedNic>();
  for (const group of managedAsgs(addresses).values()) {
    let location: string | null = null;
    for (const member of group.members) {
      const region =
        member.addresses
          .map((a) => regions.get(key(a.subnetId)))
          .find((r) => r !== undefined) ?? null;
      location ??= region;
      const id = key(member.id);
      const nic = nics.get(id) ?? {
        nicId: id,
        environmentId: member.environmentId,
        vnetId: key(member.vnetId),
        ips: member.addresses
          .map((a) => a.address)
          .filter((ip) => !ip.includes(":")),
        asgs: [],
        region,
      };
      nics.set(id, { ...nic, asgs: [...nic.asgs, group.id].sort() });
    }
    asgs.push({
      id: group.id,
      environmentId: group.environmentId,
      vnetId: key(group.vnetId),
      location,
    });
  }
  return {
    asgs: asgs.sort((a, b) => a.id.localeCompare(b.id)),
    members: [...nics.values()].sort((a, b) => a.nicId.localeCompare(b.nicId)),
  };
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
