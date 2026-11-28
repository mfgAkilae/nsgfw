import ipaddr from "ipaddr.js";
import { parseAddress, parseCidr } from "@nsgfw/model";
import { portRanges } from "./packing.js";
import type {
  Direction,
  InventoryVnet,
  NsgRule,
  PartitionKey,
} from "./types.js";

export interface FlowEndpoint {
  address: string;
  /** Omit for an endpoint outside managed and retired subnets. */
  managedNsgId?: string;
  /** Complete membership of this IPv4 IP configuration in the pinned state. */
  asgIds?: readonly string[];
}

export interface Flow {
  source: FlowEndpoint;
  destination: FlowEndpoint;
  protocol: "tcp" | "udp" | "icmp" | "esp" | "ah";
  port: number;
}

export interface EvaluationFacts {
  scopes: readonly { managedNsgId: string; vnetId: string }[];
  vnets?: readonly InventoryVnet[] | undefined;
}

type AzureDefaultName =
  | "AllowVnetInBound"
  | "AllowAzureLoadBalancerInBound"
  | "DenyAllInBound"
  | "AllowVnetOutBound"
  | "AllowInternetOutBound"
  | "DenyAllOutBound";

type Origin =
  NsgRule["origin"] | { kind: "azureDefault"; element: AzureDefaultName };
export interface EvaluationRow extends Pick<
  NsgRule,
  | "name"
  | "priority"
  | "source"
  | "destination"
  | "access"
  | "protocol"
  | "destinationPorts"
> {
  origin: Origin;
  sourcePorts?: "*";
  sourcePartition?: PartitionKey;
  destinationPartition?: PartitionKey;
}
export interface EvaluationNsg {
  managedNsgId: string;
  inbound: readonly EvaluationRow[];
  outbound: readonly EvaluationRow[];
}

export interface TagFact {
  managedNsgId: string;
  address: string;
  tag: string;
}

export interface DecisionCase extends Pick<
  EvaluationRow,
  "name" | "priority" | "access" | "origin"
> {
  /** First case whose tag memberships are all true wins. Empty means otherwise. */
  when: readonly TagFact[];
}

export type SideVerdict = NsgRule["access"] | "dependsOnTag";
export interface SideDecision {
  managedNsgId: string;
  verdict: SideVerdict;
  cases: readonly DecisionCase[];
}
export interface FlowDecision {
  verdict: SideVerdict | "noVerdict";
  outbound: SideDecision | null;
  inbound: SideDecision | null;
}

function azureDefault(
  name: AzureDefaultName,
  priority: number,
  access: NsgRule["access"],
  source: string,
  destination: string,
): EvaluationRow {
  return {
    name,
    priority,
    access,
    source: [source],
    destination: [destination],
    protocol: "*",
    destinationPorts: "*",
    origin: { kind: "azureDefault", element: name },
  };
}

export const azureDefaults = {
  inbound: [
    azureDefault(
      "AllowVnetInBound",
      65000,
      "allow",
      "VirtualNetwork",
      "VirtualNetwork",
    ),
    azureDefault(
      "AllowAzureLoadBalancerInBound",
      65001,
      "allow",
      "AzureLoadBalancer",
      "*",
    ),
    azureDefault("DenyAllInBound", 65500, "deny", "*", "*"),
  ],
  outbound: [
    azureDefault(
      "AllowVnetOutBound",
      65000,
      "allow",
      "VirtualNetwork",
      "VirtualNetwork",
    ),
    azureDefault("AllowInternetOutBound", 65001, "allow", "*", "Internet"),
    azureDefault("DenyAllOutBound", 65500, "deny", "*", "*"),
  ],
};

type Address = ReturnType<typeof parseAddress>;

function within(address: Address, prefix: string) {
  if (!prefix.includes("/"))
    return address.toString() === parseAddress(prefix).toString();
  const [network, bits] = parseCidr(prefix);
  return address.kind() === network.kind() && address.match(network, bits);
}

export function vnetSpaces(managedNsgId: string, facts: EvaluationFacts) {
  const scope = facts.scopes.find(
    (s) => s.managedNsgId.toLowerCase() === managedNsgId.toLowerCase(),
  );
  const own = facts.vnets?.find(
    (v) => v.id.toLowerCase() === scope?.vnetId.toLowerCase(),
  );
  if (!own) return [];
  const peers = new Set(
    own.peerings
      .filter(
        (p) => p.connected && p.allowVirtualNetworkAccess && p.coversWholeVnet,
      )
      .map((p) => p.remoteVnetId.toLowerCase()),
  );
  return [
    ...own.addressSpaces,
    ...(facts.vnets ?? [])
      .filter((v) => peers.has(v.id.toLowerCase()))
      .flatMap((v) => v.addressSpaces),
  ];
}

function parseEndpoint(input: FlowEndpoint) {
  return {
    address: parseAddress(input.address),
    asgs: input.asgIds && new Set(input.asgIds.map((id) => id.toLowerCase())),
  };
}

export const azureLoadBalancerAddress = "168.63.129.16";

function selectors(
  endpoint: ReturnType<typeof parseEndpoint>,
  localSpaces: readonly string[],
  tagFact: (address: string, tag: string) => TagFact,
) {
  const ip = endpoint.address.toString();
  const local = localSpaces.some((prefix) => within(endpoint.address, prefix));
  return (
    values: readonly string[],
    partition?: PartitionKey,
  ): boolean | TagFact | "missingAsgs" => {
    if (partition?.[0] === "asg") {
      if (endpoint.address.kind() !== "ipv4") return false;
      const memberships = endpoint.asgs;
      if (!memberships) return "missingAsgs";
      return values.some((id) => memberships.has(id.toLowerCase()));
    }
    // A compiled side is one tag, one ASG chunk, or a list of literal prefixes.
    const first = values[0];
    if (first === undefined) return false;
    if (first === "*") return true;
    if (
      partition?.[0] === "tag" ||
      (!partition && !first.includes("/") && !ipaddr.isValid(first))
    ) {
      const tag = first.toLowerCase();
      if (tag === "azureloadbalancer") return ip === azureLoadBalancerAddress;
      if (local && tag === "virtualnetwork") return true;
      if (local && tag === "internet") return false;
      return tagFact(ip, tag);
    }
    return values.some((value) => within(endpoint.address, value));
  };
}

function firstCase(
  cases: readonly DecisionCase[],
  present: readonly TagFact[],
) {
  return cases.find((c) => c.when.every((f) => present.includes(f)));
}

function decideSide(
  nsg: EvaluationNsg,
  direction: Direction,
  flow: Flow,
  source: ReturnType<typeof parseEndpoint>,
  destination: ReturnType<typeof parseEndpoint>,
  facts: EvaluationFacts,
  tags: Map<string, TagFact>,
): SideDecision {
  const { managedNsgId } = nsg;
  const spaces = vnetSpaces(managedNsgId, facts);
  function tagFact(address: string, tag: string) {
    const key = JSON.stringify([managedNsgId.toLowerCase(), address, tag]);
    let fact = tags.get(key);
    if (!fact) {
      fact = { managedNsgId, address, tag };
      tags.set(key, fact);
    }
    return fact;
  }
  const from = selectors(source, spaces, tagFact);
  const to = selectors(destination, spaces, tagFact);
  const cases: DecisionCase[] = [];
  const rows = [...nsg[direction], ...azureDefaults[direction]].sort(
    (a, b) => a.priority - b.priority,
  );
  for (const row of rows) {
    if (row.protocol !== "*" && row.protocol.toLowerCase() !== flow.protocol)
      continue;
    if (
      !portRanges(row.destinationPorts).some(
        (range) => range.from <= flow.port && flow.port <= range.to,
      )
    )
      continue;
    const src = from(row.source, row.sourcePartition);
    if (src === false) continue;
    const dst = to(row.destination, row.destinationPartition);
    if (dst === false) continue;
    const when = [
      ...new Set(
        [src, dst].filter(
          (value): value is TagFact => typeof value === "object",
        ),
      ),
    ];
    // With positive membership tests, this row can win exactly when it wins
    // with only its required facts set. Earlier rows exclude all their supersets.
    if (firstCase(cases, when)) continue;
    if (src === "missingAsgs" || dst === "missingAsgs")
      throw new RangeError(
        `Missing pinned ASG membership for ${src === "missingAsgs" ? flow.source.address : flow.destination.address}`,
      );
    cases.push({
      when,
      name: row.name,
      priority: row.priority,
      access: row.access,
      origin: row.origin,
    });
    if (!when.length) break;
  }
  const allows = cases.some((c) => c.access === "allow");
  const denies = cases.some((c) => c.access === "deny");
  return {
    managedNsgId,
    verdict: allows && denies ? "dependsOnTag" : allows ? "allow" : "deny",
    cases,
  };
}

function flowVerdict(
  outbound: SideDecision | null,
  inbound: SideDecision | null,
): FlowDecision["verdict"] {
  if (!outbound || !inbound)
    return (outbound ?? inbound)?.verdict ?? "noVerdict";
  if (outbound.verdict === "deny" || inbound.verdict === "deny") return "deny";
  if (outbound.verdict === "allow") return inbound.verdict;
  if (inbound.verdict === "allow") return outbound.verdict;
  if (outbound.managedNsgId !== inbound.managedNsgId) return "dependsOnTag";
  // Within one NSG both directions see the same tag memberships. A pair of
  // allow cases is possible if their combined requirements still select both.
  for (const out of outbound.cases) {
    if (out.access !== "allow") continue;
    for (const into of inbound.cases) {
      if (into.access !== "allow") continue;
      const present = [...out.when, ...into.when];
      if (
        firstCase(outbound.cases, present) === out &&
        firstCase(inbound.cases, present) === into
      )
        return "dependsOnTag";
    }
  }
  return "deny";
}

/** Evaluate the initiating packet against the supplied compiled NSGs and pinned facts. */
export function evaluateFlow(
  nsgs: readonly EvaluationNsg[],
  flow: Flow,
  facts: EvaluationFacts,
): FlowDecision {
  if (!Number.isInteger(flow.port) || flow.port < 0 || flow.port > 65535)
    throw new RangeError("Invalid destination port");
  const source = parseEndpoint(flow.source);
  const destination = parseEndpoint(flow.destination);
  if (source.address.kind() !== destination.address.kind())
    throw new RangeError("Flow endpoints must use the same IP family");
  const tags = new Map<string, TagFact>();
  function side(id: string | undefined, direction: Direction) {
    if (id === undefined) return null;
    const nsg = nsgs.find(
      (n) => n.managedNsgId.toLowerCase() === id.toLowerCase(),
    );
    if (!nsg) throw new RangeError(`Missing compiled NSG: ${id}`);
    return decideSide(nsg, direction, flow, source, destination, facts, tags);
  }
  const outbound = side(flow.source.managedNsgId, "outbound");
  const inbound = side(flow.destination.managedNsgId, "inbound");
  return { outbound, inbound, verdict: flowVerdict(outbound, inbound) };
}
