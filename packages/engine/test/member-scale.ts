import {
  addressUnion,
  type ManagedAsgState,
  type NicMembership,
  type PlanPolicy,
  type PlanSubnet,
  type PolicyRow,
  type WriteFacts,
  type WriteState,
} from "../src/index.js";
import type { MemberStepInput } from "../src/member-steps.js";

/** Issue 209: a Change set that moves every network interface of a tier from
 * one Managed ASG to another. "unorderable" adds a deny between green
 * members above an allow from VirtualNetwork, which every interface that is
 * not yet green opens. "fallback" lists the members' IPs on the db NSG, as
 * the IP fallback does for an ASG object in another VNet. */
export type RuleSet = "trivial" | "realistic" | "unorderable" | "fallback";

const vnet = "v1";
const subnet = (id: string, prefix: string): PlanSubnet => ({
  subnetId: "s-" + id,
  zoneId: id,
  nsgId: id,
  vnetId: vnet,
  prefixes: [prefix],
});
const subnets = [
  subnet("web", "10.1.1.0/24"),
  subnet("db", "10.1.3.0/24"),
  subnet("app", "10.1.16.0/20"),
];
const row = (
  name: string,
  priority: number,
  overrides: Partial<PolicyRow>,
): PolicyRow => ({
  name,
  priority,
  access: "allow",
  protocol: "Tcp",
  source: ["*"],
  destination: ["*"],
  destinationPorts: "*",
  ...overrides,
});
const port = (n: number) => ({ from: n, to: n });
const asg = (side: "source" | "destination", id: string) =>
  side === "source"
    ? { source: [id], sourcePartition: ["asg", 1] as const }
    : { destination: [id], destinationPartition: ["asg", 1] as const };
const denyAll = row("deny-all", 4000, { access: "deny", protocol: "*" });
const allowOut = row("allow-out", 3900, { protocol: "*" });
/** Literal rules from other spokes, as a Rule base of some size has them. */
const filler = (count: number, offset: number) =>
  Array.from({ length: count }, (_, i) =>
    row("lit-" + String(i), offset + i, {
      source: [`10.${String(20 + i)}.0.0/24`],
      destinationPorts: port(9000 + i),
    }),
  );

const sources = (
  rules: RuleSet,
  group: string,
  members: readonly string[],
): Partial<PolicyRow> | null =>
  rules !== "fallback"
    ? asg("source", group)
    : members.length
      ? { source: [...members] }
      : null;

function policies(
  rules: RuleSet,
  members: { blue: readonly string[]; green: readonly string[] },
): PlanPolicy[] {
  const green = sources(rules, "asg-green", members.green),
    blue = sources(rules, "asg-blue", members.blue);
  if (rules === "trivial")
    return ["web", "db", "app"].map((id) => ({
      managedNsgId: id,
      inbound: [denyAll],
      outbound: [allowOut, denyAll],
    }));
  return [
    {
      managedNsgId: "web",
      inbound: [
        row("admins-https", 100, {
          ...asg("source", "asg-admins"),
          destinationPorts: port(443),
        }),
        ...filler(20, 1000),
        denyAll,
      ],
      outbound: [allowOut, denyAll],
    },
    {
      managedNsgId: "db",
      inbound: [
        row("admins-rdp", 100, {
          ...asg("source", "asg-admins"),
          destinationPorts: port(3389),
        }),
        ...(green
          ? [row("green-sql", 110, { ...green, destinationPorts: port(1433) })]
          : []),
        ...(blue
          ? [row("blue-pg", 120, { ...blue, destinationPorts: port(5432) })]
          : []),
        ...filler(20, 1000),
        denyAll,
      ],
      outbound: [allowOut, denyAll],
    },
    {
      managedNsgId: "app",
      inbound: [
        row("admins-ssh", 100, {
          ...asg("source", "asg-admins"),
          destinationPorts: port(22),
        }),
        ...(rules === "unorderable"
          ? [
              row("green-no-jobs", 101, {
                ...asg("source", "asg-green"),
                ...asg("destination", "asg-green"),
                access: "deny",
                destinationPorts: port(9000),
              }),
              row("vnet-jobs", 102, {
                source: ["VirtualNetwork"],
                destinationPorts: port(9000),
              }),
            ]
          : []),
        row("blue-metrics", 110, {
          ...asg("source", "asg-blue"),
          destinationPorts: port(9100),
        }),
        row("web-https", 120, {
          source: ["10.1.1.0/24"],
          destinationPorts: port(443),
        }),
        ...filler(20, 1000),
        denyAll,
      ],
      outbound: [
        // The green tier must not reach web.
        row("green-no-web", 100, {
          ...asg("source", "asg-green"),
          access: "deny",
          protocol: "*",
          destination: ["10.1.1.0/24"],
        }),
        allowOut,
        denyAll,
      ],
    },
  ];
}

const group = (id: string): ManagedAsgState => ({
  id,
  environmentId: "env",
  vnetId: vnet,
  location: "westeurope",
});
const nic = (id: string, ip: string, asgs: string[]): NicMembership => ({
  nicId: id,
  environmentId: "env",
  vnetId: vnet,
  ips: [ip],
  asgs,
});
const appIp = (i: number) =>
  `10.1.${String(16 + Math.floor((i + 4) / 256))}.${String((i + 4) % 256)}`;

/** An Azure resource ID prefix for network interfaces (issue 221). */
export const azureNics =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-app/providers/Microsoft.Network/networkInterfaces/";

/** Issue 230: `count` spoke subnets of the same VNet whose NSGs change a
 * literal rule in the same Change set. */
function spokes(count: number, port: number) {
  const ids = Array.from({ length: count }, (_, i) => i);
  return {
    subnets: ids.map((i) =>
      subnet("spoke-" + String(i), `10.1.${String(32 + i)}.0/24`),
    ),
    nsgs: ids.map((i): PlanPolicy => ({
      managedNsgId: "spoke-" + String(i),
      inbound: [
        row("web-api", 100, {
          source: ["10.1.1.0/24"],
          destinationPorts: { from: port, to: port },
        }),
        denyAll,
      ],
      outbound: [allowOut, denyAll],
    })),
  };
}

/** `count` network interfaces in the app subnet leave asg-blue and join
 * asg-green. Ten admin interfaces in web keep asg-admins. `prefix` goes in
 * front of every interface ID. `changed` spoke NSGs in the same VNet change
 * along (issue 230). */
export function memberMove(
  count: number,
  rules: RuleSet,
  prefix = "",
  changed = 0,
) {
  if (changed > 200) throw new RangeError("At most 200 spoke subnets");
  const before = spokes(changed, 8080),
    after = spokes(changed, 8443);
  const admins = Array.from({ length: 10 }, (_, i) =>
    nic(prefix + "admin-" + String(i), "10.1.1." + String(10 + i), [
      "asg-admins",
    ]),
  );
  const tier = (asg: string) =>
    Array.from({ length: count }, (_, i) =>
      nic(prefix + "app-" + String(i).padStart(5, "0"), appIp(i), [asg]),
    );
  const ips = Array.from({ length: count }, (_, i) => appIp(i));
  const asgs = ["asg-admins", "asg-blue", "asg-green"].map(group);
  const deployed: WriteState = {
    nsgs: [...policies(rules, { blue: ips, green: [] }), ...before.nsgs],
    subnets: [...subnets, ...before.subnets],
    asgs,
    members: [...admins, ...tier("asg-blue")],
  };
  const target: WriteState = {
    nsgs: [...policies(rules, { blue: [], green: ips }), ...after.nsgs],
    subnets: [...subnets, ...after.subnets],
    asgs,
    members: [...admins, ...tier("asg-green")],
  };
  const facts: WriteFacts = {
    pinnedVnets: [{ id: vnet, addressSpaces: ["10.1.0.0/16"], peerings: [] }],
    asgMembers: new Map(),
  };
  // What planWrites hands the member-step planner for these states.
  const local = addressUnion(["10.1.0.0/16"]);
  const input: MemberStepInput = {
    deployed,
    target,
    deployedMembers: deployed.members ?? [],
    targetMembers: target.members ?? [],
    asgs: new Map(asgs.map((a) => [a.id, []])),
    local: () => local,
  };
  return { deployed, target, facts, input };
}
