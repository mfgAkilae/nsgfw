import { isDeepStrictEqual } from "node:util";
import { vnetSpaces } from "../../src/evaluate.js";
import {
  intersection,
  policyDeltas,
  witness,
  type CrossingWitness,
  type PlanPolicy,
  type PolicyDelta,
} from "../../src/flow-space.js";
import {
  addressRange,
  addressUnion,
  zoneRangeIndex,
} from "../../src/prefixes.js";
import type { InventoryVnet } from "../../src/types.js";
import type {
  ComparePolicyRules,
  PlanSubnet,
  ResourceWrite,
  WriteEdge,
  WriteFacts,
  WriteState,
} from "../../src/write-plan.js";
import { referencePlanMemberSteps } from "./member-steps.js";

// The write plan before issue 221: one edge per pair of writes at a
// member-step boundary, with member steps from the planner before issue 209.
// It imports nothing at runtime from write-plan.ts or member-steps.ts, so a
// test can mock both.

/** Same message and cycle as the engine's WriteOrderError. */
export class ReferenceWriteOrderError extends Error {
  readonly code = "notOrderable";
  constructor(readonly cycle: readonly WriteEdge[]) {
    super(
      "The write order has a cycle: " +
        [cycle[0]?.before, ...cycle.map((e) => e.after)].join(" → "),
    );
  }
}
function required<T>(values: Map<string, T>, id: string, kind: string): T {
  const value = values.get(id);
  if (value === undefined) throw new RangeError(`Missing ${kind}: ${id}`);
  return value;
}
function equalPolicyRules(observed: PlanPolicy, desired: PlanPolicy) {
  return (
    isDeepStrictEqual(observed.inbound, desired.inbound) &&
    isDeepStrictEqual(observed.outbound, desired.outbound)
  );
}

interface Crossing {
  sourceZone: string;
  destinationZone: string;
  witness: CrossingWitness;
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

function order(writes: Map<string, ResourceWrite>, edges: WriteEdge[]) {
  const incoming = new Map(
    [...writes.keys()].map((id) => [id, new Set<WriteEdge>()]),
  );
  const outgoing = new Map<string, WriteEdge[]>();
  for (const edge of edges) {
    required(incoming, edge.after, "dependent write").add(edge);
    const next = outgoing.get(edge.before) ?? [];
    next.push(edge);
    outgoing.set(edge.before, next);
  }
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
      for (const edge of outgoing.get(id) ?? []) {
        const deps = required(incoming, edge.after, "dependent write");
        deps.delete(edge);
        if (!deps.size) next.push(edge.after);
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
      const [edge] = required(incoming, node, "blocked write");
      if (!edge) throw new Error("Missing dependency for " + node);
      trace.push(edge);
      node = edge.before;
    }
    throw new ReferenceWriteOrderError(
      trace.slice(history.get(node)).reverse(),
    );
  }
  if (deletions.length) steps.push(deletions.sort());
  return steps;
}

function memberSteps(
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
  const plan = referencePlanMemberSteps({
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
  });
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

function addMemberWrites(
  members: NonNullable<ReturnType<typeof memberSteps>>,
  writes: Map<string, ResourceWrite>,
  changes: readonly Change[],
  old: ReadonlyMap<string, WriteState["nsgs"][number]>,
  desired: ReadonlyMap<string, WriteState["nsgs"][number]>,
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
      if (steps.has(1)) addEdge(nicWrite(nic, 1), change.write, "settle");
      if (steps.has(2))
        addEdge(
          change.write,
          nicWrite(nic, 2),
          change.subnet.hasPrivateEndpoint ? "privateEndpointSettle" : "settle",
        );
    }
  for (const [a, b] of members.boundaries)
    addEdge(nicWrite(a, 1), nicWrite(b, 2), "settle");
}

export function referencePlanWrites(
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
  if (members) addMemberWrites(members, writes, changes, old, desired, addEdge);
  const dependencies = [...edges.values()];
  const steps = order(writes, dependencies);
  return {
    writes: steps.flat().map((id) => required(writes, id, "planned write")),
    edges: dependencies,
    steps,
  };
}
