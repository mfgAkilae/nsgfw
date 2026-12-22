import type { RuleBase } from "@nsgfw/model";
import type { ArmBaseline } from "@nsgfw/model/environments";
import { managedAsgs } from "./managed-asg.js";
import type {
  ManagedAsgState,
  MemberStepError,
  NicMembership,
} from "./member-steps.js";
import type { PlacementInventory } from "./types.js";

const key = (id: string) => id.toLowerCase();
export type MemberNic = NicMembership & { region?: string | null };
export interface MemberState {
  asgs: readonly ManagedAsgState[];
  members: readonly MemberNic[];
  /** Deployed ASGs adopted in place whose marker is not written yet, with
   * the state their marker write expects (ADR 0006). */
  adopted?: readonly { value: ManagedAsgState; baseline: ArmBaseline }[];
}

/** Managed ASGs and memberships of a Version. Private endpoints never join. */
export function targetMembership(
  addresses: RuleBase["addresses"],
  inventory: Pick<PlacementInventory, "subnets">,
) {
  const regions = new Map(
    inventory.subnets?.map((s) => [key(s.id), s.region]) ?? [],
  );
  const asgs: ManagedAsgState[] = [];
  const nics = new Map<string, MemberNic>();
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

/** The membership member steps write: Managed ASGs and network interfaces of
 * the given Environments. */
export function membershipIn(
  state: MemberState,
  environments: ReadonlySet<string>,
) {
  const asgs = state.asgs.filter((a) => environments.has(a.environmentId));
  const ids = new Set(asgs.map((a) => key(a.id)));
  return {
    asgs,
    members: state.members.flatMap((m) =>
      environments.has(m.environmentId)
        ? [{ ...m, asgs: m.asgs.filter((g) => ids.has(key(g))) }]
        : [],
    ),
  };
}

/** The flows of a member step that cannot be ordered, with the Environment
 * and VNet that scope each network interface. */
export function memberStepFailure(
  error: MemberStepError,
  members: readonly NicMembership[],
) {
  const nics = new Map(members.map((m) => [key(m.nicId), m]));
  return {
    limit: error.reason === "memberCombinationLimit",
    flows: error.flows.map((flow) => ({
      ...flow,
      nics: flow.nics.map((id) => ({
        id,
        environmentId: nics.get(key(id))?.environmentId ?? "",
        vnetId: nics.get(key(id))?.vnetId ?? "",
      })),
    })),
  };
}

/** ADR 0024: Deployed and target membership of the Environments that run
 * member steps. A Managed ASG that is being deleted is referenced only by
 * Deployed NSGs, so its Deployed members become its pins. A released ASG lies
 * in a subscription that left its Environment, so no member step writes it. */
export function memberStepStates(
  deployed: MemberState,
  addresses: RuleBase["addresses"],
  inventory: Pick<PlacementInventory, "subnets" | "networkInterfaces">,
  environments: ReadonlySet<string>,
  asgMembers: Map<string, string[]>,
  released: ReadonlySet<string> = new Set(),
) {
  const kept = (a: ManagedAsgState) => !released.has(key(a.id));
  const pins = targetMembership(addresses, inventory);
  const desired = { ...pins, asgs: pins.asgs.filter(kept) };
  // Azure binds membership to the network interface, not to the address it
  // had when the member step was written. An adopt can move that address.
  const pinned = new Map(desired.members.map((m) => [key(m.nicId), m.ips]));
  for (const nic of inventory.networkInterfaces ?? [])
    if (!pinned.has(key(nic.id)))
      pinned.set(
        key(nic.id),
        nic.ipConfigurations
          .map((c) => c.address)
          .filter((ip) => !ip.includes(":")),
      );
  const before = membershipIn(
    {
      asgs: deployed.asgs.filter(kept),
      members: deployed.members.map((m) => ({
        ...m,
        ips: pinned.get(key(m.nicId)) ?? m.ips,
      })),
    },
    environments,
  );
  const after = membershipIn(desired, environments);
  for (const asg of before.asgs)
    if (!asgMembers.has(key(asg.id)))
      asgMembers.set(
        key(asg.id),
        before.members.flatMap((m) =>
          m.asgs.some((g) => key(g) === key(asg.id)) ? [...m.ips] : [],
        ),
      );
  // An adopted ASG the Version still uses gets its marker through a write
  // against the adopted state. Otherwise it is deleted like any other.
  const adopted = new Set(deployed.adopted?.map((a) => key(a.value.id)));
  const targeted = new Set(after.asgs.map((a) => key(a.id)));
  return {
    deployed: {
      ...before,
      asgs: before.asgs.filter(
        (a) => !adopted.has(key(a.id)) || !targeted.has(key(a.id)),
      ),
    },
    target: after,
  };
}
