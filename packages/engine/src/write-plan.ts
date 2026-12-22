import type { RuleBase } from "@nsgfw/model";
import { managedAsgs } from "./managed-asg.js";
import type { PlacementInventory } from "./types.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { vnetSpaces } from "./evaluate.js";
import { required } from "./coverage.js";
import type { TranslationSnapshot } from "./incremental.js";
import { filtersPrivateEndpoints } from "./private-endpoints.js";
import {
  intersection,
  policyDeltas,
  witness,
  type CrossingWitness,
  type PlanPolicy,
  type PolicyDelta,
} from "./flow-space.js";
import { addressRange, addressUnion, zoneRangeIndex } from "./prefixes.js";
import type { InventoryVnet } from "./types.js";
import {
  memberFlowChanges,
  planMemberSteps,
  type ManagedAsgState,
  type MemberStepWrite,
  type NicMembership,
} from "./member-steps.js";

export type { CrossingWitness, PlanPolicy, PolicyRow } from "./flow-space.js";

export interface PlanSubnet {
  subnetId: string;
  zoneId: string;
  vnetId: string;
  prefixes: readonly string[];
  /** Null means the subnet is known to have no NSG. */
  nsgId: string | null;
  hasPrivateEndpoint?: boolean;
  /** Endpoint addresses not filtered by this subnet's NSG. */
  unfilteredEndpointIps?: readonly string[];
}
export interface WriteState {
  /** Unmanaged policies supply existing content for swaps and are never deleted. */
  nsgs: readonly (PlanPolicy & { managed?: boolean; zoneId?: string })[];
  subnets: readonly PlanSubnet[];
  /** Member steps are planned only when both states carry Managed ASGs
   * and their IPv4 members (ADR 0024). */
  asgs?: readonly ManagedAsgState[];
  members?: readonly NicMembership[];
}
/** Resource targets from a translated Version. For deployment, supply the
 * separately persisted Deployed state, including pre-onboarding associations. */
export function versionWriteState(
  snapshot: Pick<TranslationSnapshot, "inventory" | "nsgs"> & {
    base: Pick<TranslationSnapshot["base"], "zones">;
  },
): WriteState {
  const inventory = indexed(snapshot.inventory.subnets ?? [], (s) => s.id);
  const endpointSubnets = new Set(
    snapshot.inventory.privateEndpointSubnetIds?.map(key),
  );
  const retired = snapshot.nsgs.flatMap(
    ({ zoneId, managedNsgId, retiredSubnet }) =>
      retiredSubnet
        ? [
            {
              id: zoneId,
              managedNsgId,
              subnetId: retiredSubnet.id,
              vnetId: retiredSubnet.vnetId,
              prefixes: retiredSubnet.prefixes,
              settings: { extraPrefixes: [] },
            },
          ]
        : [],
  );
  return {
    nsgs: snapshot.nsgs,
    subnets: [...snapshot.base.zones, ...retired].map((zone) => {
      const pinned = inventory.get(key(zone.subnetId));
      return {
        subnetId: zone.subnetId,
        zoneId: zone.id,
        vnetId: zone.vnetId,
        prefixes: [
          ...(pinned?.prefixes ?? zone.prefixes),
          ...zone.settings.extraPrefixes,
        ],
        nsgId: zone.managedNsgId,
        hasPrivateEndpoint: Boolean(
          pinned?.privateEndpointIps?.length ||
          endpointSubnets.has(key(zone.subnetId)),
        ),
        unfilteredEndpointIps:
          pinned && !filtersPrivateEndpoints(pinned)
            ? (pinned.privateEndpointIps ?? [])
            : [],
      };
    }),
  };
}
/** ASG membership can change outside the Tool. For one plan, compare both
 * policies against the same pinned membership so a live join is not treated
 * as a change caused by an NSG write. */
export function pinnedAsgMembers(
  inventory: Pick<PlacementInventory, "externalAsgs">,
  addresses: RuleBase["addresses"] = [],
) {
  const result = new Map<string, string[]>();
  for (const asg of inventory.externalAsgs ?? []) {
    if (!("members" in asg)) continue;
    result.set(
      asg.id.toLowerCase(),
      asg.members.flatMap((member) =>
        member.addresses.flatMap(({ address }) =>
          address.includes(":") ? [] : [address],
        ),
      ),
    );
  }
  for (const group of managedAsgs(addresses).values())
    result.set(
      group.id,
      group.members.flatMap((w) =>
        w.addresses.map((c) => c.address).filter((a) => !a.includes(":")),
      ),
    );
  return result;
}

export interface WriteFacts {
  pinnedVnets?: readonly InventoryVnet[];
  observedVnets?: readonly InventoryVnet[];
  asgMembers?: ReadonlyMap<string, readonly string[]>;
}
export interface ResourceWrite {
  id: string;
  kind:
    | "createNsg"
    | "updateNsg"
    | "associateSubnet"
    | "deleteNsg"
    | "createAsg"
    | "deleteAsg"
    | "updateNic";
  resourceId: string;
  /** The member step of an updateNic write. */
  step?: 1 | 2;
  member?: Omit<MemberStepWrite, "step">;
  asg?: ManagedAsgState;
  /** Preview only: the repository pipeline of a Terraform Environment writes
   * it, with permissions the tool cannot read (ADR 0010). */
  pipeline?: true;
  /** Preview only: ASGs on an IPv6 IP configuration alone that the Terraform
   * pipeline would copy onto the IPv4 ones (ADR 0006). */
  ipv6Copied?: string[];
}
interface Crossing {
  sourceZone: string;
  destinationZone: string;
  witness: CrossingWitness;
}
export interface WriteEdge {
  before: string;
  after: string;
  wait: "succeeded" | "settle" | "privateEndpointSettle";
  crossings: Crossing[];
}
/** A member-step boundary between groups of writes, or the NSG writes a
 * member step holds back (ADR 0024): every write of `after` waits until every
 * write of `before` has succeeded and then the Settle time of `wait`. It
 * stands for the edges from each write of `before` to each of `after`. The
 * network interface writes of `after` belong to one Environment. */
export interface WriteBarrier {
  id: string;
  before: string[];
  after: string[];
  wait: "settle" | "privateEndpointSettle";
}

const key = (id: string) => id.toLowerCase();
const nsgWrite = (id: string) => "nsg:" + key(id);
const subnetWrite = (id: string) => "subnet:" + key(id);
const asgWrite = (id: string) => "asg:" + key(id);
const nicWrite = (id: string, step: 1 | 2) =>
  "nic" + String(step) + ":" + key(id);
const deferred = new Set<ResourceWrite["kind"]>(["deleteNsg", "deleteAsg"]);
function indexed<T>(items: readonly T[], id: (item: T) => string) {
  const map = new Map<string, T>();
  for (const item of items) {
    const k = key(id(item));
    if (map.has(k)) throw new Error("Duplicate resource: " + k);
    map.set(k, item);
  }
  return map;
}

function pinnedPeerings(facts: WriteFacts) {
  const observed = indexed(facts.observedVnets ?? [], (v) => v.id);
  return (facts.pinnedVnets ?? []).map((vnet) => {
    const present = new Set(
      observed
        .get(key(vnet.id))
        ?.peerings.filter(
          (p) =>
            p.connected && p.allowVirtualNetworkAccess && p.coversWholeVnet,
        )
        .map((p) => key(p.remoteVnetId)),
    );
    return {
      ...vnet,
      peerings: vnet.peerings.filter((p) => present.has(key(p.remoteVnetId))),
    };
  });
}
interface Change {
  subnet: PlanSubnet;
  write: string;
  inbound: PolicyDelta[];
  outbound: PolicyDelta[];
}
function findCrossings(
  changes: Change[],
  add: (a: Change, b: Change, crossing: Crossing) => void,
) {
  const bySubnet = new Map(
    changes
      .filter((c) => c.inbound.length)
      .map((c) => [key(c.subnet.subnetId), c]),
  );
  const index = zoneRangeIndex(
    new Map([...bySubnet].map(([id, c]) => [id, c.subnet.prefixes])),
    addressRange,
  );
  for (const source of changes)
    for (const out of source.outbound) {
      const candidates = new Set<string>();
      for (const range of out.box.destination)
        index({ ...range, family: out.box.family }, (id) => {
          candidates.add(id);
          return true;
        });
      for (const id of candidates) {
        const destination = required(bySubnet, id, "destination subnet");
        if (source.write === destination.write) continue;
        // One witness proves this direction of the edge. A different protocol or
        // a different pair of Zones can still impose the reverse edge.
        for (const incoming of destination.inbound) {
          if (out.access === incoming.access) continue;
          const hit = intersection(out.box, incoming.box);
          const packet = hit && witness(hit);
          if (!packet) continue;
          const evidence = {
            sourceZone: source.subnet.zoneId,
            destinationZone: destination.subnet.zoneId,
            witness: packet,
          };
          if (out.access === "deny") add(source, destination, evidence);
          else add(destination, source, evidence);
          break;
        }
      }
    }
}

export class WriteOrderError extends Error {
  readonly code = "notOrderable";
  constructor(readonly cycle: readonly WriteEdge[]) {
    super(
      "The write order has a cycle: " +
        [cycle[0]?.before, ...cycle.map((e) => e.after)].join(" → "),
    );
  }
}

// Topological levels expose independent writes. On failure follow real incoming
// edges among the remaining nodes until they repeat, excluding downstream tails.
// A barrier releases its writes in the level after its last write before.
function order(
  writes: Map<string, ResourceWrite>,
  edges: WriteEdge[],
  barriers: readonly WriteBarrier[],
) {
  type Link = WriteEdge | WriteBarrier;
  const isBarrier = (item: Link): item is WriteBarrier =>
    Array.isArray(item.after);
  const incoming = new Map(
    [...writes.keys()].map((id) => [id, new Set<Link>()]),
  );
  const outgoing = new Map<string, Link[]>();
  const link = (before: string, item: Link) => {
    const next = outgoing.get(before) ?? [];
    next.push(item);
    outgoing.set(before, next);
  };
  for (const edge of edges) {
    required(incoming, edge.after, "dependent write").add(edge);
    link(edge.before, edge);
  }
  const open = new Map<WriteBarrier, number>();
  for (const barrier of barriers) {
    open.set(barrier, barrier.before.length);
    for (const id of barrier.after)
      required(incoming, id, "dependent write").add(barrier);
    for (const id of barrier.before) link(id, barrier);
  }
  const release = (item: Link, id: string, next: string[]) => {
    const deps = required(incoming, id, "dependent write");
    deps.delete(item);
    if (!deps.size) next.push(id);
  };
  const steps: string[][] = [];
  const deletions: string[] = [];
  let ready = [...incoming].filter(([, deps]) => !deps.size).map(([id]) => id);
  while (ready.length) {
    const active = ready.filter(
      (id) => !deferred.has(writes.get(id)?.kind ?? "updateNsg"),
    );
    if (active.length)
      steps.push(
        active.sort(
          (a, b) =>
            Number(writes.get(b)?.kind === "createNsg") -
              Number(writes.get(a)?.kind === "createNsg") ||
            (a < b ? -1 : a > b ? 1 : 0),
        ),
      );
    deletions.push(
      ...ready.filter((id) =>
        deferred.has(writes.get(id)?.kind ?? "updateNsg"),
      ),
    );
    const next: string[] = [];
    for (const id of ready) {
      incoming.delete(id);
      for (const item of outgoing.get(id) ?? []) {
        if (!isBarrier(item)) {
          release(item, item.after, next);
          continue;
        }
        const left = (open.get(item) ?? 0) - 1;
        open.set(item, left);
        if (!left) for (const after of item.after) release(item, after, next);
      }
    }
    ready = next;
  }
  const first = incoming.keys().next().value;
  if (first !== undefined) {
    const history = new Map<string, number>();
    const trace: WriteEdge[] = [];
    let node = first;
    while (!history.has(node)) {
      history.set(node, trace.length);
      const [item] = required(incoming, node, "blocked write");
      if (!item) throw new Error("Missing dependency for " + node);
      const edge: WriteEdge = isBarrier(item)
        ? {
            before: item.before.find((id) => incoming.has(id)) ?? node,
            after: node,
            wait: item.wait,
            crossings: [],
          }
        : item;
      trace.push(edge);
      node = edge.before;
    }
    throw new WriteOrderError(trace.slice(history.get(node)).reverse());
  }
  if (deletions.length) steps.push(deletions.sort());
  return steps;
}

function memberStepInput(
  deployed: WriteState,
  target: WriteState,
  facts: WriteFacts,
  vnets: readonly InventoryVnet[],
) {
  if (!deployed.members || !target.members) return;
  const asgs = new Map(facts.asgMembers);
  for (const asg of [...(deployed.asgs ?? []), ...(target.asgs ?? [])])
    if (!asgs.has(key(asg.id))) asgs.set(key(asg.id), []);
  const local = new Map<string, ReturnType<typeof addressUnion>>();
  return {
    deployed,
    target,
    deployedMembers: deployed.members,
    targetMembers: target.members,
    asgs,
    local: (vnetId: string) => {
      let spaces = local.get(key(vnetId));
      if (!spaces) {
        spaces = addressUnion(
          vnetSpaces("", { scopes: [{ managedNsgId: "", vnetId }], vnets }),
        );
        local.set(key(vnetId), spaces);
      }
      return spaces;
    },
  };
}

/** The flows a change of membership alone opens or closes (ADR 0024). */
export function memberFlows(
  deployed: WriteState,
  target: WriteState,
  facts: WriteFacts = {},
  limit?: number,
) {
  const input = memberStepInput(deployed, target, facts, pinnedPeerings(facts));
  return input ? memberFlowChanges(input, limit) : [];
}

function memberSteps(
  deployed: WriteState,
  target: WriteState,
  facts: WriteFacts,
  vnets: readonly InventoryVnet[],
) {
  const input = memberStepInput(deployed, target, facts, vnets);
  if (!input) return;
  const plan = planMemberSteps(input);
  return {
    ...plan,
    asgs: {
      before: indexed(deployed.asgs ?? [], (a) => a.id),
      after: indexed(target.asgs ?? [], (a) => a.id),
    },
  };
}

function policyAsgs(policy: PlanPolicy | undefined) {
  const result = new Set<string>();
  for (const row of policy ? [...policy.inbound, ...policy.outbound] : [])
    for (const side of ["source", "destination"] as const)
      if (row[`${side}Partition`]?.[0] === "asg")
        for (const id of row[side]) result.add(key(id));
  return result;
}

/** ADR 0024. A member step holds back an NSG write in the VNet of one of its
 * network interfaces, or one that changes a flow to or from its IPs. */
function addMemberWrites(
  members: NonNullable<ReturnType<typeof memberSteps>>,
  writes: Map<string, ResourceWrite>,
  changes: readonly Change[],
  old: ReadonlyMap<string, WriteState["nsgs"][number]>,
  desired: ReadonlyMap<string, WriteState["nsgs"][number]>,
  targets: ReadonlyMap<string, PlanSubnet>,
  addEdge: (before: string, after: string, wait: WriteEdge["wait"]) => void,
) {
  const { before, after } = members.asgs;
  for (const [id, asg] of after)
    if (!before.has(id))
      writes.set(asgWrite(id), {
        id: asgWrite(id),
        kind: "createAsg",
        resourceId: asg.id,
        asg,
      });
  for (const [id, asg] of before)
    if (!after.has(id))
      writes.set(asgWrite(id), {
        id: asgWrite(id),
        kind: "deleteAsg",
        resourceId: asg.id,
        asg,
      });
  const nics = new Map<string, Set<1 | 2>>();
  for (const { step, ...member } of members.writes) {
    const id = nicWrite(member.value.nicId, step);
    writes.set(id, {
      id,
      kind: "updateNic",
      resourceId: member.value.nicId,
      step,
      member,
    });
    nics.set(
      key(member.value.nicId),
      (nics.get(key(member.value.nicId)) ?? new Set<1 | 2>()).add(step),
    );
    for (const asg of member.join)
      if (writes.get(asgWrite(asg))?.kind === "createAsg")
        addEdge(asgWrite(asg), id, "succeeded");
    for (const asg of member.leave)
      if (writes.get(asgWrite(asg))?.kind === "deleteAsg")
        addEdge(id, asgWrite(asg), "succeeded");
  }
  for (const write of writes.values()) {
    if (!write.id.startsWith("nsg:")) continue;
    const id = write.id.slice(4);
    for (const asg of policyAsgs(desired.get(id)))
      if (writes.get(asgWrite(asg))?.kind === "createAsg")
        addEdge(asgWrite(asg), write.id, "succeeded");
    for (const asg of policyAsgs(old.get(id)))
      if (writes.get(asgWrite(asg))?.kind === "deleteAsg")
        addEdge(write.id, asgWrite(asg), "succeeded");
  }
  // The writes each held write waits for, with the wait of each edge.
  const heldNsgs = new Map<string, Map<string, WriteEdge["wait"]>>();
  const heldNics = new Map<string, Map<string, WriteEdge["wait"]>>();
  const hold = (
    into: Map<string, Map<string, WriteEdge["wait"]>>,
    before: string,
    after: string,
    wait: WriteEdge["wait"],
  ) => {
    const waits = into.get(after) ?? new Map<string, WriteEdge["wait"]>();
    into.set(after, waits);
    if (waits.get(before) !== "privateEndpointSettle") waits.set(before, wait);
  };
  for (const change of changes)
    for (const [nic, steps] of nics) {
      const value = members.nics.get(nic);
      if (!value) continue;
      const points = value.ips.map((ip) => addressRange(ip).first);
      const held =
        key(change.subnet.vnetId) === key(value.vnetId) ||
        [...change.inbound, ...change.outbound].some(
          ({ box }) =>
            box.family === "ipv4" &&
            [...box.source, ...box.destination].some((r) =>
              points.some((p) => r.first <= p && p <= r.last),
            ),
        );
      if (!held) continue;
      if (steps.has(1))
        hold(heldNsgs, nicWrite(nic, 1), change.write, "settle");
      if (steps.has(2))
        hold(
          heldNics,
          change.write,
          nicWrite(nic, 2),
          change.subnet.hasPrivateEndpoint ? "privateEndpointSettle" : "settle",
        );
    }
  // What a write before a barrier writes. A replan stores a barrier only
  // under a new name, so a Version that changes an NSG before it must name
  // another one.
  const content = (id: string) =>
    writes.get(id)?.member ??
    (id.startsWith("nsg:")
      ? desired.get(id.slice(4))
      : targets.get(id.slice(id.indexOf(":") + 1))) ??
    null;
  return [
    ...heldBarriers(heldNsgs, () => "", content, addEdge),
    ...heldBarriers(
      heldNics,
      (after) =>
        members.nics.get(after.slice(after.indexOf(":") + 1))?.environmentId ??
        "",
      content,
      addEdge,
    ),
    ...memberBarriers(members, writes, addEdge),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Issue 230: the held writes that wait for the same writes with the same
 * wait form a group, per Environment of the network interface writes among
 * them. A group becomes a barrier when that lists fewer writes than its
 * edges would. The deployment plan gives the NSG and subnet writes after a
 * barrier one row per Environment. */
function heldBarriers(
  held: ReadonlyMap<string, ReadonlyMap<string, WriteEdge["wait"]>>,
  environment: (after: string) => string,
  content: (write: string) => unknown,
  addEdge: (before: string, after: string, wait: WriteEdge["wait"]) => void,
) {
  const names = [
    ...new Set([...held.values()].flatMap((waits) => [...waits.keys()])),
  ].sort();
  const index = new Map(names.map((id, i) => [id, i]));
  const groups = new Map<
    string,
    {
      env: string;
      before: string[];
      after: string[];
      wait: WriteBarrier["wait"];
    }
  >();
  for (const after of [...held.keys()].sort())
    for (const wait of ["settle", "privateEndpointSettle"] as const) {
      const before = [...(held.get(after) ?? [])]
        .flatMap(([id, w]) => (w === wait ? [id] : []))
        .sort();
      if (!before.length) continue;
      const env = environment(after);
      const group = JSON.stringify([
        env,
        wait,
        before.map((id) => index.get(id)),
      ]);
      const entry = groups.get(group) ?? { env, before, after: [], wait };
      entry.after.push(after);
      groups.set(group, entry);
    }
  const barriers: WriteBarrier[] = [];
  for (const { env, before, after, wait } of groups.values()) {
    if (before.length * after.length <= before.length + after.length) {
      for (const a of before) for (const b of after) addEdge(a, b, wait);
      continue;
    }
    const hash = createHash("sha256").update(
      JSON.stringify([
        "held",
        env,
        wait,
        before.map((id) => [id, content(id)]),
      ]),
    );
    barriers.push({
      id: "barrier:" + hash.digest("hex").slice(0, 32),
      before,
      after,
      wait,
    });
  }
  return barriers;
}

/** Issue 221: a boundary group becomes a barrier per Environment of its
 * last-step writes when that lists fewer writes than its edges would. */
function memberBarriers(
  members: NonNullable<ReturnType<typeof memberSteps>>,
  writes: ReadonlyMap<string, ResourceWrite>,
  addEdge: (before: string, after: string, wait: WriteEdge["wait"]) => void,
) {
  const rank = (atoms: readonly { nicId: string }[]) => {
    const result = new Map<string, number>();
    for (const { nicId } of atoms)
      if (!result.has(nicId)) result.set(nicId, result.size);
    return result;
  };
  const firstRank = rank(members.atoms.first),
    lastRank = rank(members.atoms.last);
  const pairs: [string, string][] = [];
  const barriers: WriteBarrier[] = [];
  for (const { before, after } of members.boundaries) {
    const byEnvironment = new Map<string, string[]>();
    for (const nic of after) {
      const env = members.nics.get(nic)?.environmentId ?? "";
      byEnvironment.set(env, [...(byEnvironment.get(env) ?? []), nic]);
    }
    for (const [env, group] of byEnvironment) {
      if (before.length * group.length <= before.length + group.length) {
        for (const a of before) for (const b of group) pairs.push([a, b]);
        continue;
      }
      const ids = before.map((nic) => nicWrite(nic, 1)).sort();
      const hash = createHash("sha256").update(
        JSON.stringify([env, ids.map((id) => [id, writes.get(id)?.member])]),
      );
      barriers.push({
        id: "barrier:" + hash.digest("hex").slice(0, 32),
        before: ids,
        after: group.map((nic) => nicWrite(nic, 2)).sort(),
        wait: "settle",
      });
    }
  }
  pairs.sort(
    ([a, b], [c, d]) =>
      (firstRank.get(a) ?? 0) - (firstRank.get(c) ?? 0) ||
      (lastRank.get(b) ?? 0) - (lastRank.get(d) ?? 0),
  );
  for (const [a, b] of pairs) addEdge(nicWrite(a, 1), nicWrite(b, 2), "settle");
  return barriers;
}

export function equalPolicyRules(observed: PlanPolicy, desired: PlanPolicy) {
  return (
    isDeepStrictEqual(observed.inbound, desired.inbound) &&
    isDeepStrictEqual(observed.outbound, desired.outbound)
  );
}
export type ComparePolicyRules = typeof equalPolicyRules;

type PolicyWrite = {
  resourceId: string;
  kind: string;
  policy: PlanPolicy | null;
};
type ClosingFacts = Pick<WriteFacts, "pinnedVnets" | "observedVnets"> &
  Pick<PlacementInventory, "externalAsgs">;

/** What a write does to traffic against the Deployed state, or null when it
 * can open traffic or leaves no proof. Only an in-place NSG change with known
 * policy inputs can prove anything. */
function policyWriteEffect(deployed: WriteState, facts: ClosingFacts) {
  const old = indexed(deployed.nsgs, (policy) => policy.managedNsgId);
  const vnets = pinnedPeerings(facts);
  const subnetsByNsg = new Map<string, PlanSubnet[]>();
  for (const subnet of deployed.subnets) {
    if (!subnet.nsgId) continue;
    const id = key(subnet.nsgId);
    const subnets = subnetsByNsg.get(id) ?? [];
    subnets.push(subnet);
    subnetsByNsg.set(id, subnets);
  }
  const locals = new Map<string, ReturnType<typeof addressUnion>>();
  const localOf = (vnetId: string) => {
    const id = key(vnetId);
    const local =
      locals.get(id) ??
      addressUnion(
        vnetSpaces(id, { scopes: [{ managedNsgId: id, vnetId }], vnets }),
      );
    locals.set(id, local);
    return local;
  };
  // ASG pins list NIC IDs for IPv6-only members and every IP of each IPv4
  // member. Neither identifies which IPv6 configurations the selector matches.
  const asgs = pinnedAsgMembers({
    externalAsgs: (facts.externalAsgs ?? []).filter(
      (asg) =>
        "ipv6OnlyMemberIds" in asg &&
        asg.ipv6OnlyMemberIds.length === 0 &&
        asg.members.every(
          (member) =>
            member.addresses.length > 0 &&
            member.addresses.every(({ address }) => !address.includes(":")),
        ),
    ),
  });
  return ({ kind, resourceId, policy }: PolicyWrite) => {
    const id = key(resourceId);
    const before = old.get(id);
    if (kind !== "updateNsg" || !before || !policy || before.managed === false)
      return null;
    const subnets = subnetsByNsg.get(id);
    if (!subnets) return null;
    let effect: "closes" | "unchanged" = "unchanged";
    for (const direction of ["inbound", "outbound"] as const) {
      if (
        [...before[direction], ...policy[direction]].some(
          (rule) =>
            (rule.sourcePartition?.[0] === "asg" &&
              rule.source.some((id) => !asgs.has(key(id)))) ||
            (rule.destinationPartition?.[0] === "asg" &&
              rule.destination.some((id) => !asgs.has(key(id)))),
        )
      )
        return null;
      for (const subnet of subnets) {
        const deltas = policyDeltas(
          before,
          policy,
          direction,
          ["0.0.0.0/0", "::/0"],
          { local: localOf(subnet.vnetId), includeLoadBalancer: true, asgs },
          [],
        );
        if (deltas.some((delta) => delta.access === "allow")) return null;
        if (deltas.length) effect = "closes";
      }
    }
    return effect;
  };
}

/** Terraform batches any remaining plan that can open traffic. */
export function closesOnlyNsgWrites(
  deployed: WriteState,
  writes: readonly PolicyWrite[],
  facts: ClosingFacts,
) {
  const effectOf = policyWriteEffect(deployed, facts);
  let closed = false;
  for (const write of writes) {
    const effect = effectOf(write);
    if (!effect) return false;
    if (effect === "closes") closed = true;
  }
  return closed;
}

/** The writes that closesOnlyNsgWrites proves each on its own. */
export function closingNsgWrites<T extends PolicyWrite>(
  deployed: WriteState,
  writes: readonly T[],
  facts: ClosingFacts,
): Set<T> {
  const effectOf = policyWriteEffect(deployed, facts);
  return new Set(writes.filter((write) => effectOf(write) === "closes"));
}

/** Plan from what the subnets actually carry. An adopted or Retired NSG is an
 * ordinary policy in these states. A shared legacy NSG has managed: false. */
export function planWrites(
  deployed: WriteState,
  target: WriteState,
  facts: WriteFacts = {},
  comparePolicyRules: ComparePolicyRules = equalPolicyRules,
) {
  const old = indexed(deployed.nsgs, (n) => n.managedNsgId);
  const desired = indexed(target.nsgs, (n) => n.managedNsgId);
  const subnets = indexed(deployed.subnets, (s) => s.subnetId);
  const targets = indexed(target.subnets, (s) => s.subnetId);
  const vnets = pinnedPeerings(facts);
  const writes = new Map<string, ResourceWrite>();
  const edges = new Map<string, WriteEdge>();
  const changes: Change[] = [];
  const members = memberSteps(deployed, target, facts, vnets);
  // Crossing flows see the members as they are after the first step.
  const asgMembers = members?.afterFirst ?? facts.asgMembers;
  function addEdge(
    before: string,
    after: string,
    wait: WriteEdge["wait"],
    crossing?: Crossing,
  ) {
    const id = JSON.stringify([before, after]);
    let edge = edges.get(id);
    if (!edge) {
      edge = { before, after, wait, crossings: [] };
      edges.set(id, edge);
    }
    if (wait === "privateEndpointSettle" || edge.wait === "succeeded")
      edge.wait = wait;
    if (
      crossing &&
      !edge.crossings.some(
        (c) =>
          c.sourceZone === crossing.sourceZone &&
          c.destinationZone === crossing.destinationZone,
      )
    )
      edge.crossings.push(crossing);
  }
  for (const id of new Set([...old.keys(), ...desired.keys()])) {
    const a = old.get(id);
    const b = desired.get(id);
    if (a === b || b?.managed === false || (!b && a?.managed === false))
      continue;
    // Re-onboarding transfers the ownership tag even when the NSG rules match.
    if (a && b && a.zoneId === b.zoneId && comparePolicyRules(a, b)) continue;
    const resourceId =
      b?.managedNsgId ?? required(old, id, "deployed NSG").managedNsgId;
    writes.set(nsgWrite(id), {
      id: nsgWrite(id),
      resourceId,
      kind: !b ? "deleteNsg" : a ? "updateNsg" : "createNsg",
    });
  }
  for (const [id, subnet] of targets) {
    const prior = subnets.get(id);
    if (!prior) throw new Error("Missing deployed association for " + id);
    const from = prior.nsgId && key(prior.nsgId);
    const to = subnet.nsgId && key(subnet.nsgId);
    const previous = from === null ? null : old.get(from);
    const current = to === null ? null : desired.get(to);
    if (previous === undefined || current === undefined)
      throw new Error("Missing associated NSG content for " + id);
    const swapped = from !== to;
    const write = swapped ? subnetWrite(id) : to && nsgWrite(to);
    if (!write) continue;
    if (swapped) {
      writes.set(write, {
        id: write,
        resourceId: subnet.subnetId,
        kind: "associateSubnet",
      });
      if (to && writes.has(nsgWrite(to)))
        addEdge(nsgWrite(to), write, "succeeded");
      if (from && writes.get(nsgWrite(from))?.kind === "deleteNsg")
        addEdge(write, nsgWrite(from), "succeeded");
    } else if (!writes.has(write)) continue;
    const subnetScope = { managedNsgId: id, vnetId: subnet.vnetId };
    const local = addressUnion(
      vnetSpaces(id, { scopes: [subnetScope], vnets }),
    );
    const context = {
      local,
      ...(asgMembers && { asgs: asgMembers }),
    };
    const prefixes = [...prior.prefixes, ...subnet.prefixes];
    const effective = {
      ...subnet,
      prefixes,
      hasPrivateEndpoint: Boolean(
        prior.hasPrivateEndpoint || subnet.hasPrivateEndpoint,
      ),
    };
    const bypass = subnet.unfilteredEndpointIps ?? [];
    changes.push({
      subnet: effective,
      write,
      inbound: policyDeltas(
        previous,
        current,
        "inbound",
        prefixes,
        context,
        bypass,
      ),
      outbound: policyDeltas(
        previous,
        current,
        "outbound",
        prefixes,
        context,
        bypass,
      ),
    });
  }
  for (const [id, subnet] of subnets) {
    if (!targets.has(id) && subnet.nsgId && writes.has(nsgWrite(subnet.nsgId)))
      throw new Error("Missing target association for " + id);
  }
  findCrossings(changes, (a, b, c) => {
    addEdge(
      a.write,
      b.write,
      a.subnet.hasPrivateEndpoint ? "privateEndpointSettle" : "settle",
      c,
    );
  });
  const barriers = members
    ? addMemberWrites(members, writes, changes, old, desired, targets, addEdge)
    : [];
  const dependencies = [...edges.values()];
  const steps = order(writes, dependencies, barriers);
  return {
    writes: steps.flat().map((id) => required(writes, id, "planned write")),
    edges: dependencies,
    barriers,
    steps,
  };
}

export interface RecentWrite {
  id: string;
  previous: WriteState["nsgs"][number] | PlanSubnet | null;
  confirmedAt: Date;
  succeededAt?: Date;
}

/** Checkpoints can precede a superseding Version by less than one Settle time.
 * Reconstruct those transitions to find crossings no longer visible in the
 * current Deployed state. The caller supplies only the unexpired time window. */
export function remainingSettleDependencies<T extends RecentWrite>(
  deployed: WriteState,
  target: WriteState,
  facts: WriteFacts,
  recent: readonly T[],
  settle: number,
  privateSettle: number,
) {
  const ordinary = recent.filter((w) => /^(nsg|subnet):/.test(w.id));
  const barriers = nsgSettleDependencies(
    deployed,
    target,
    facts,
    ordinary,
    settle,
    privateSettle,
  );
  // The preimage of a membership write is not reconstructed. Every write
  // waits a Settle time after the latest one, like a member-step boundary.
  // Creating or deleting a Managed ASG changes no traffic. A member-step
  // barrier succeeded with the last of the writes before it.
  const members = recent.filter((w) => /^(nic[12]|barrier):/.test(w.id));
  if (!members.length) return barriers;
  const latest = members.reduce((a, b) =>
    (a.succeededAt ?? a.confirmedAt) >= (b.succeededAt ?? b.confirmedAt)
      ? a
      : b,
  );
  for (const { id } of planWrites(deployed, target, facts).writes)
    barriers.push({
      after: id,
      predecessor: latest,
      wait: "settle",
      seconds: settle,
      crossings: [],
    });
  return barriers;
}

function nsgSettleDependencies<T extends RecentWrite>(
  deployed: WriteState,
  target: WriteState,
  facts: WriteFacts,
  recent: readonly T[],
  settle: number,
  privateSettle: number,
) {
  const barriers: {
    after: string;
    predecessor: T;
    wait: WriteEdge["wait"];
    seconds: number;
    crossings: WriteEdge["crossings"];
  }[] = [];
  if (!recent.length || target.subnets.length < 2) return barriers;
  const nsgs = indexed(deployed.nsgs, (n) => n.managedNsgId),
    subnets = indexed(deployed.subnets, (s) => s.subnetId);
  const confirmed = new Map<string, T>();
  // Undo newest first so repeated writes end at their earliest preimage.
  const newestFirst = [...recent].sort(
    (a, b) => b.confirmedAt.getTime() - a.confirmedAt.getTime(),
  );
  for (const write of newestFirst) {
    const id = write.id.slice(write.id.indexOf(":") + 1);
    if (write.id.startsWith("nsg:")) nsgs.delete(id);
    else subnets.delete(id);
    const old = write.previous;
    if (old && "managedNsgId" in old) nsgs.set(id, old);
    else if (old) subnets.set(id, old);
    if (!confirmed.has(write.id)) confirmed.set(write.id, write);
  }
  try {
    const earlier = {
      nsgs: [...nsgs.values()],
      subnets: [...subnets.values()],
    };
    for (const edge of planWrites(earlier, target, facts).edges) {
      const predecessor = confirmed.get(edge.before);
      if (predecessor && edge.wait !== "succeeded") {
        barriers.push({
          after: edge.after,
          predecessor,
          wait: edge.wait,
          crossings: edge.crossings,
          seconds: edge.wait === "settle" ? settle : privateSettle,
        });
      }
    }
    if (confirmed.size === recent.length) return barriers;
  } catch {
    // The preimage can predate subnet onboarding or contain a crossing cycle.
  }
  // An ambiguous preimage requires the longest propagation window.
  barriers.length = 0;
  const latest = recent.reduce((a, b) =>
    (a.succeededAt ?? a.confirmedAt) >= (b.succeededAt ?? b.confirmedAt)
      ? a
      : b,
  );
  const wait = privateSettle >= settle ? "privateEndpointSettle" : "settle";
  for (const { id } of planWrites(deployed, target, facts).writes)
    barriers.push({
      after: id,
      predecessor: latest,
      wait,
      seconds: Math.max(settle, privateSettle),
      crossings: [],
    });
  return barriers;
}

export function remainingSettleTimes(
  deployed: WriteState,
  target: WriteState,
  facts: WriteFacts,
  recent: readonly RecentWrite[],
  settle: number,
  privateSettle: number,
) {
  const deadlines = new Map<string, number>();
  for (const { after, predecessor, seconds } of remainingSettleDependencies(
    deployed,
    target,
    facts,
    recent,
    settle,
    privateSettle,
  )) {
    const until =
      (predecessor.succeededAt ?? predecessor.confirmedAt).getTime() +
      1000 * seconds;
    deadlines.set(after, Math.max(until, deadlines.get(after) ?? 0));
  }
  return deadlines;
}
