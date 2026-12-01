import { isDeepStrictEqual } from "node:util";
import {
  translateDraft,
  type DraftInput,
  type Finding,
  type PlacementInventory,
  type InventorySubnet,
  type InventoryVnet,
} from "@nsgfw/engine";
import type {
  ArmMemberEvidence,
  NetworkObservation,
  ObservedExternalAsg,
} from "@nsgfw/model/inventory";
import type { Workload, Zone } from "@nsgfw/model";

export const inventoryActor = "tool:inventory-adopt";

type MemberAddresses = Workload["addresses"];
export type Fact =
  | { kind: "externalAsg"; id: string; value: ObservedExternalAsg | null }
  | { kind: "vnet"; id: string; value: InventoryVnet | null }
  | {
      kind: "subnet";
      id: string;
      value: InventorySubnet | null;
      gateway: boolean;
      endpoint: boolean;
    }
  /** An ASG object member as Azure holds it now; null when it was deleted. */
  | {
      kind: "member";
      id: string;
      value: { addresses: MemberAddresses } | null;
    };
export type InventoryProposal = {
  closesOnly?: true;
  /** Only automatic Adopt cases of ADR 0006, committed without Approval. */
  automatic?: true;
  validationFindings?: readonly Finding[];
  environment: string;
  facts: Fact[];
  zones: string[];
};
export type PollFacts = {
  networkInterfaces: NetworkObservation["networkInterfaces"];
  privateEndpoints: NetworkObservation["privateEndpoints"];
  workloadCatalogComplete?: true;
  /** Members ARM answered as not found. Only these count as deleted. */
  deletedMembers?: string[];
  /** ASGs ARM answered as not found. */
  deletedAsgs?: string[];
  /** By network interface ARM returned, the ASGs on its IPv4 IP
   * configurations. */
  memberAsgs?: Record<string, string[]>;
  asgCatalogComplete?: true;
  // Pre-catalog publishers consume Import prefix evidence from this array.
  externalAsgs: { id: string; addresses: string[] }[];
  bindings: Record<string, string | null>;
  members: string[];
  facts: Fact[];
};

const key = (s: string) => s.toLowerCase();
const sorted = (values: readonly string[]) => [...new Set(values)].sort();
const subscription = (id: string) => key(id).split("/")[2] ?? "";

export function pollFacts(
  network: NetworkObservation,
  members: readonly string[],
  evidence: ArmMemberEvidence = { deleted: [], ipv4Asgs: {} },
): PollFacts {
  const endpoint = new Set(network.privateEndpointSubnetIds.map(key));
  const vnetBySubnet = new Map(
    network.subnets.map((s) => [key(s.id), key(s.vnetId)]),
  );
  const facts: Fact[] = [
    ...network.vnets.map(
      ({ id, addressSpaces, dnsServers, peerings }): Fact => ({
        kind: "vnet",
        id: key(id),
        value: {
          id: key(id),
          addressSpaces: sorted(addressSpaces),
          ...(dnsServers && { dnsServers }),
          peerings: peerings
            .map((p) => ({ ...p, remoteVnetId: key(p.remoteVnetId) }))
            .sort((a, b) => a.remoteVnetId.localeCompare(b.remoteVnetId)),
        },
      }),
    ),
    ...network.subnets.map(
      ({
        id,
        vnetId,
        region,
        prefixes,
        privateEndpointIps,
        privateEndpointNetworkPolicies,
        applicationGatewayV2,
        asgUnsupported,
      }): Fact => ({
        kind: "subnet",
        id: key(id),
        value: {
          id: key(id),
          vnetId: key(vnetId),
          region,
          // An older observation did not classify service compatibility.
          ...(network.externalAsgs && { asgUnsupported: !!asgUnsupported }),
          prefixes: sorted(prefixes),
          privateEndpointIps: sorted(privateEndpointIps),
          privateEndpointNetworkPolicies,
        },
        gateway: !!applicationGatewayV2,
        endpoint: endpoint.has(key(id)),
      }),
    ),
    ...(network.externalAsgs ?? []).map((asg): Fact => ({
      kind: "externalAsg",
      id: key(asg.id),
      value: {
        ...asg,
        id: key(asg.id),
        members: asg.members
          .map((member) => ({
            ...member,
            id: key(member.id),
            addresses: member.addresses
              .map((c) => {
                const subnetId = key(c.subnetId);
                const vnetId = vnetBySubnet.get(subnetId);
                return {
                  subnetId,
                  address: c.address,
                  ...(vnetId && { vnetId }),
                };
              })
              .sort(
                (a, b) =>
                  a.subnetId.localeCompare(b.subnetId) ||
                  a.address.localeCompare(b.address),
              ),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
        ipv6OnlyMemberIds: sorted(asg.ipv6OnlyMemberIds.map(key)),
      },
    })),
  ];
  const allowed = sorted(members.map(key));
  if (
    facts.some((f) => !allowed.includes(subscription(f.id))) ||
    new Set(facts.map((f) => f.id)).size !== facts.length
  )
    throw new Error("Ambiguous or out-of-scope inventory observation");
  if (
    [...network.networkInterfaces, ...network.privateEndpoints].some(
      (r) => !allowed.includes(subscription(r.id)),
    ) ||
    network.externalAsgs?.some(
      (asg) =>
        asg.members.some(
          (m) =>
            !allowed.includes(subscription(m.id)) ||
            m.addresses.some(
              (c) => !allowed.includes(subscription(c.subnetId)),
            ),
        ) ||
        asg.ipv6OnlyMemberIds.some((id) => !allowed.includes(subscription(id))),
    )
  )
    throw new Error("Network resource outside observed subscriptions");
  const proven = sorted(
    evidence.deleted
      .map(key)
      .filter((id) => allowed.includes(subscription(id))),
  );
  const isAsg = (id: string) =>
    id.includes("/providers/microsoft.network/applicationsecuritygroups/");
  const memberAsgs = Object.fromEntries(
    Object.entries(evidence.ipv4Asgs)
      .map(([id, asgs]) => [key(id), sorted(asgs.map(key))] as const)
      .filter(([id]) => allowed.includes(subscription(id)))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const importPrefixes = new Map<string, string[]>();
  for (const nsg of [
    ...(network.nsgs ?? []),
    ...(network.managedNsgs?.map((n) => n.snapshot) ?? []),
  ]) {
    for (const [id, prefixes] of Object.entries(nsg.asgMembers ?? {})) {
      if (allowed.includes(subscription(id)))
        importPrefixes.set(key(id), sorted(prefixes));
    }
  }
  return {
    networkInterfaces: network.networkInterfaces,
    privateEndpoints: network.privateEndpoints,
    ...(network.workloadCatalogComplete && { workloadCatalogComplete: true }),
    ...(proven.some((id) => !isAsg(id)) && {
      deletedMembers: proven.filter((id) => !isAsg(id)),
    }),
    ...(proven.some(isAsg) && { deletedAsgs: proven.filter(isAsg) }),
    ...(Object.keys(memberAsgs).length && { memberAsgs }),
    externalAsgs: [...importPrefixes].map(([id, addresses]) => ({
      id,
      addresses,
    })),
    ...(network.externalAsgs && { asgCatalogComplete: true }),
    bindings: Object.fromEntries(
      network.subnets.map((s) => [key(s.id), s.nsgId && key(s.nsgId)]),
    ),
    members: allowed,
    facts: facts.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

// A proposal patches resource identities; unrelated facts adopted by a later Version survive Rebase.
export function applyFacts(
  inventory: PlacementInventory,
  zones: readonly Zone[],
  all: readonly Fact[],
): PlacementInventory {
  const facts = all.filter((f) => f.kind !== "member");
  if (!facts.length) return inventory;
  const subnets = new Map(
    (
      inventory.subnets ??
      zones.map((z) => ({
        id: z.subnetId,
        vnetId: z.vnetId,
        prefixes: z.prefixes,
      }))
    ).map((s) => [key(s.id), s as InventorySubnet]),
  );
  const vnets = new Map(inventory.vnets?.map((v) => [key(v.id), v]));
  const gateways = new Set(inventory.applicationGatewayV2SubnetIds.map(key)),
    endpoints = new Set(inventory.privateEndpointSubnetIds?.map(key));
  const asgs = new Map(inventory.externalAsgs?.map((a) => [key(a.id), a]));
  let asgChanged = false;
  let subnetChanged = false,
    vnetChanged = false;
  for (const fact of facts) {
    if (fact.kind === "vnet") {
      vnetChanged = true;
      if (fact.value) vnets.set(fact.id, fact.value);
      else vnets.delete(fact.id);
    } else if (fact.kind === "externalAsg") {
      asgChanged = true;
      // An older deployed NSG may still reference the removed resource.
      // Keep explicit proof of absence while that reference is being removed.
      asgs.set(
        fact.id,
        fact.value ?? {
          id: fact.id,
          missing: true,
          members: [],
          ipv6OnlyMemberIds: [],
        },
      );
    } else {
      subnetChanged = true;
      if (fact.value) subnets.set(fact.id, fact.value);
      else subnets.delete(fact.id);
      if (fact.gateway) gateways.add(fact.id);
      else gateways.delete(fact.id);
      if (fact.endpoint) endpoints.add(fact.id);
      else endpoints.delete(fact.id);
    }
  }
  return {
    ...inventory,
    ...(asgChanged && { externalAsgs: [...asgs.values()] }),
    ...(vnetChanged && { vnets: [...vnets.values()] }),
    ...(subnetChanged && {
      subnets: [...subnets.values()],
      applicationGatewayV2SubnetIds: sorted([...gateways]),
      privateEndpointSubnetIds: sorted([...endpoints]),
    }),
  };
}

export function ancillaryFacts(
  inventory: PlacementInventory,
  zones: readonly Zone[],
  environment: string,
  poll: PollFacts,
): PlacementInventory {
  // An outgoing subscription keeps its Version facts until its Zones have been resolved.
  const moved = new Set(
    zones
      .filter((z) => z.environmentId !== environment)
      .map((z) => subscription(z.subnetId)),
  );
  const members = new Set(poll.members.filter((id) => !moved.has(id)));
  const missingSubnets = new Set(
    zones
      .filter(
        (z) =>
          z.environmentId === environment &&
          !Object.hasOwn(poll.bindings, key(z.subnetId)),
      )
      .map((z) => key(z.subnetId)),
  );
  const frozen = new Set([
    ...(inventory.networkInterfaces ?? [])
      .filter((n) =>
        n.ipConfigurations.some((c) => missingSubnets.has(key(c.subnetId))),
      )
      .map((n) => key(n.id)),
    ...(inventory.privateEndpoints ?? [])
      .filter((e) => missingSubnets.has(key(e.subnetId)))
      .map((e) => key(e.id)),
  ]);
  const replace = <T extends { id: string }>(
    previous: readonly T[] | undefined,
    observed: readonly T[],
  ) => [
    ...(previous ?? []).filter(
      (r) => frozen.has(key(r.id)) || !members.has(subscription(r.id)),
    ),
    ...observed.filter(
      (r) => !frozen.has(key(r.id)) && members.has(subscription(r.id)),
    ),
  ];
  return {
    ...inventory,
    networkInterfaces: replace(
      inventory.networkInterfaces,
      poll.networkInterfaces,
    ),
    privateEndpoints: replace(
      inventory.privateEndpoints,
      poll.privateEndpoints,
    ),
    subscriptions: replace(
      inventory.subscriptions,
      [...members].map((sub) => ({
        id: "/subscriptions/" + sub,
        environmentId: environment,
      })),
    ),
  };
}

export function inventoryDelta(
  inventory: PlacementInventory,
  zones: readonly Zone[],
  environment: string,
  poll: PollFacts,
) {
  const observed = new Map(poll.facts.map((f) => [f.id, f]));
  const flagged = zones.filter(
    (z) =>
      z.environmentId === environment &&
      (!poll.members.includes(subscription(z.subnetId)) ||
        !observed.has(key(z.subnetId))),
  );
  // Freeze the enclosing VNet too. It may be referenced by a Rule in another Zone.
  const frozen = new Set(
    [
      ...flagged,
      ...zones.filter(
        (z) =>
          z.environmentId !== environment &&
          poll.members.includes(subscription(z.subnetId)),
      ),
    ].flatMap((z) => [key(z.subnetId), key(z.vnetId)]),
  );
  const moved = new Set(
    zones
      .filter((z) => z.environmentId !== environment)
      .map((z) => subscription(z.subnetId)),
  );
  const prior: Fact[] = [
    ...(inventory.vnets ?? []).map((value): Fact => ({
      kind: "vnet",
      id: key(value.id),
      value,
    })),
    ...(inventory.subnets ?? []).map((value): Fact => ({
      kind: "subnet",
      id: key(value.id),
      value,
      gateway: inventory.applicationGatewayV2SubnetIds.some(
        (id) => key(id) === key(value.id),
      ),
      endpoint: !!inventory.privateEndpointSubnetIds?.some(
        (id) => key(id) === key(value.id),
      ),
    })),
  ];
  if (poll.asgCatalogComplete) {
    for (const value of inventory.externalAsgs ?? [])
      if ("members" in value && !value.missing)
        prior.push({ kind: "externalAsg", id: key(value.id), value });
  }
  const previous = new Map(prior.map((f) => [f.id, f]));
  const changes: Fact[] = [];
  for (const id of sorted([...observed.keys(), ...previous.keys()])) {
    if (
      frozen.has(id) ||
      moved.has(subscription(id)) ||
      !poll.members.includes(subscription(id))
    )
      continue;
    const old = previous.get(id);
    if (
      old?.kind === "externalAsg" ||
      observed.get(id)?.kind === "externalAsg"
    ) {
      const next = observed.get(id) ?? {
        kind: "externalAsg" as const,
        id,
        value: null,
      };
      const touchesFrozenSubnet = [old, next].some(
        (fact) =>
          fact?.kind === "externalAsg" &&
          fact.value?.members.some((m) =>
            m.addresses.some((c) => frozen.has(key(c.subnetId))),
          ),
      );
      if (!touchesFrozenSubnet && !isDeepStrictEqual(old, next))
        changes.push(next);
      continue;
    }
    const next =
      observed.get(id) ??
      (old?.kind === "vnet"
        ? { kind: "vnet" as const, id, value: null }
        : {
            kind: "subnet" as const,
            id,
            value: null,
            gateway: false,
            endpoint: false,
          });
    if (!isDeepStrictEqual(old, next)) changes.push(next);
  }
  return { changes, flagged };
}

type Inputs = Pick<DraftInput, "baseline" | "stored">;
export function classifyFacts(input: Inputs, changes: Fact[]) {
  let inventory: PlacementInventory = input.stored?.inventory ?? {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
  };
  const translate = (candidateInventory: PlacementInventory) =>
    translateDraft({
      ...input,
      candidate: input.baseline,
      candidateInventory,
      engineReview: "ordinary",
      edits: [],
    });
  const neutral: Fact[] = [],
    impactful: Fact[] = [];
  // Most observed resources are unrelated. Prove an entire group neutral in one
  // incremental translation, bisecting only groups that change a managed NSG.
  function partition(group: Fact[]) {
    if (!group.length) return;
    const next = applyFacts(inventory, input.baseline.zones, group);
    try {
      if (!translate(next).preview.nsgs.length) {
        for (const fact of group) neutral.push(fact);
        inventory = next;
        return;
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    if (group.length === 1) {
      impactful.push(...group);
      return;
    }
    const middle = Math.floor(group.length / 2);
    partition(group.slice(0, middle));
    partition(group.slice(middle));
  }
  partition(changes);
  return { neutral, impactful, inventory };
}
