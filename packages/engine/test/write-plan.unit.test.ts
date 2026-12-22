import { describe, expect, it } from "vitest";
import {
  closesOnlyNsgWrites,
  closingNsgWrites,
  createTranslationSnapshot,
  evaluateFlow,
  versionWriteState,
  planWrites,
  remainingSettleTimes,
  WriteOrderError,
  type PolicyRow,
  type PlanPolicy,
  type PlanSubnet,
  type WriteState,
} from "../src/index.js";
import { estate, inventory, rule, zone } from "./evaluation-estate.js";
import type { InventoryExternalAsg, InventoryVnet } from "../src/types.js";

function row(name: string, overrides: Partial<PolicyRow> = {}): PolicyRow {
  return {
    name,
    priority: 2000,
    access: "allow",
    protocol: "Tcp",
    source: ["*"],
    destination: ["*"],
    destinationPorts: { from: 22, to: 22 },
    ...overrides,
  };
}
const deny = row("deny-all", {
  priority: 4000,
  access: "deny",
  protocol: "*",
  destinationPorts: "*",
});
function nsg(
  id: string,
  inbound: PolicyRow[] = [],
  outbound: PolicyRow[] = [],
): PlanPolicy {
  return {
    managedNsgId: id,
    inbound: [...inbound, deny],
    outbound: [...outbound, deny],
  };
}
const web: PlanSubnet = {
  subnetId: "s-web",
  zoneId: "web",
  nsgId: "web",
  vnetId: "v-web",
  prefixes: ["10.0.1.0/24"],
};
const api: PlanSubnet = {
  subnetId: "s-api",
  zoneId: "api",
  nsgId: "api",
  vnetId: "v-api",
  prefixes: ["10.0.2.0/24"],
};
const state = (
  nsgs: readonly PlanPolicy[],
  subnets: readonly PlanSubnet[] = [web, api],
): WriteState => ({ nsgs, subnets });
function closes(
  old: PlanPolicy,
  next: PlanPolicy,
  ...externalAsgs: InventoryExternalAsg[]
) {
  return closesOnlyNsgWrites(
    state([old], [web]),
    [{ resourceId: "web", kind: "updateNsg", policy: next }],
    { externalAsgs },
  );
}
function externalAsg(...addresses: string[]) {
  return {
    id: "asg",
    members: [
      {
        id: "nic",
        addresses: addresses.map((address) => ({ subnetId: "s", address })),
      },
    ],
    ipv6OnlyMemberIds: [],
  };
}
const sshOut = row("ssh-out", { destination: ["VirtualNetwork"] });
const sshIn = row("ssh-in", { source: ["VirtualNetwork"] });
const rdpOut = row("rdp-out", {
  destination: ["VirtualNetwork"],
  destinationPorts: { from: 3389, to: 3389 },
});
const rdpIn = row("rdp-in", {
  source: ["VirtualNetwork"],
  destinationPorts: { from: 3389, to: 3389 },
});
const scopes: InventoryVnet[] = [web, api].map((s) => ({
  id: s.vnetId,
  addressSpaces: s.prefixes,
  peerings: [],
}));

describe("Deployment write order", () => {
  it("plans zero writes when JSONB returns the same NSG rule fields in another order", () => {
    const target = state([nsg("web", [sshIn])], [web]);
    const { name, destinationPorts, ...otherFields } = sshIn;
    const stored = state(
      [nsg("web", [{ destinationPorts, ...otherFields, name }])],
      [web],
    );
    expect(planWrites(stored, target).writes).toEqual([]);
  });
  it("plans from compiled Versions and the active Deployed content after a partial deployment", () => {
    const src = zone("web", "10.1.1.0/24");
    const dst = zone("api", "10.2.1.0/24", "spoke2");
    src.settings.egressPosture = dst.settings.egressPosture = "strict";
    const a = createTranslationSnapshot(
      estate(
        [rule("1", { destination: ["vnet"], service: ["sql"] })],
        [src, dst],
      ),
      inventory,
    );
    const b = createTranslationSnapshot(
      estate(
        [
          rule("2", {
            source: ["vnet"],
            destination: ["api"],
            service: ["sql"],
          }),
        ],
        [src, dst],
      ),
      inventory,
      a.nsgs,
    );
    const before = versionWriteState(a);
    const after = versionWriteState(b);
    const vnets = inventory.vnets ?? [];
    const plan = planWrites(before, after, {
      pinnedVnets: vnets,
      observedVnets: vnets,
    });
    expect(plan.steps).toEqual([["nsg:nsg-web"], ["nsg:nsg-api"]]);
    const packet = plan.edges[0]?.crossings[0]?.witness;
    expect(packet?.destinationPort).toBe(1433);
    if (!packet) throw new Error("Missing Crossing flow");
    const flow = {
      source: { address: packet.source, managedNsgId: "nsg-web" },
      destination: { address: packet.destination, managedNsgId: "nsg-api" },
      protocol: "tcp" as const,
      port: packet.destinationPort,
    };
    for (const snapshot of [a, b])
      expect(
        evaluateFlow(snapshot.nsgs, flow, {
          scopes: snapshot.base.zones,
          vnets,
        }).verdict,
      ).toBe("deny");
    const mixed = {
      ...before,
      nsgs: [
        ...after.nsgs.filter((n) => n.managedNsgId === "nsg-web"),
        ...before.nsgs.filter((n) => n.managedNsgId === "nsg-api"),
      ],
    };
    expect(
      planWrites(mixed, after, { pinnedVnets: vnets, observedVnets: vnets })
        .steps,
    ).toEqual([["nsg:nsg-api"]]);
    const previous = before.nsgs.find((n) => n.managedNsgId === "nsg-web");
    if (!previous) throw new Error("Missing web baseline.");
    expect(
      remainingSettleTimes(
        mixed,
        after,
        { pinnedVnets: vnets, observedVnets: vnets },
        [{ id: "nsg:nsg-web", previous, confirmedAt: new Date(1000) }],
        10,
        30,
      ),
    ).toEqual(new Map([["nsg:nsg-api", 11000]]));
  });
  it("orders Example 11's exact SSH Crossing flow and reports its per-NSG tag assumptions", () => {
    const before = state([nsg("web", [], [sshOut]), nsg("api")]);
    const target = state([nsg("web"), nsg("api", [sshIn])]);
    const plan = planWrites(before, target, { pinnedVnets: scopes });
    expect(plan.steps).toEqual([["nsg:web"], ["nsg:api"]]);
    expect(plan.edges).toHaveLength(1);
    expect(plan.edges[0]).toMatchObject({
      before: "nsg:web",
      after: "nsg:api",
      wait: "settle",
      crossings: [
        {
          sourceZone: "web",
          destinationZone: "api",
          witness: {
            source: "10.0.1.0",
            destination: "10.0.2.0",
            protocol: "Tcp",
            destinationPort: 22,
            tags: [
              {
                nsgId: "web",
                endpoint: "destination",
                tag: "virtualnetwork",
                inside: true,
              },
              {
                nsgId: "api",
                endpoint: "source",
                tag: "virtualnetwork",
                inside: true,
              },
            ],
          },
        },
      ],
    });
  });
  it("names both flows of Example 11's cycle and accepts both split Commits", () => {
    const before = state([nsg("web", [], [sshOut]), nsg("api", [], [rdpOut])]);
    const target = state([nsg("web", [rdpIn]), nsg("api", [sshIn])]);
    const closed = state([nsg("web"), nsg("api")]);
    try {
      planWrites(before, target);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(WriteOrderError);
      if (!(e instanceof WriteOrderError)) throw e;
      expect(e.code).toBe("notOrderable");
      expect(
        e.cycle
          .map((edge) => edge.crossings[0]?.witness.destinationPort)
          .sort((a, b) => Number(a) - Number(b)),
      ).toEqual([22, 3389]);
      expect(e.cycle[0]?.before).toBe(e.cycle[1]?.after);
    }
    expect(planWrites(before, closed).edges).toEqual([]);
    expect(planWrites(closed, target).edges).toEqual([]);
  });
  it.each(["shared", null])(
    "Example 19 places the closing edge on the subnet swap from %s",
    (oldId) => {
      const shared = {
        managedNsgId: "shared",
        inbound: [],
        outbound: [],
        managed: false,
      };
      const before = state(
        [nsg("web"), shared],
        [web, { ...api, vnetId: web.vnetId, nsgId: oldId }],
      );
      const target = state(
        [
          nsg(
            "web",
            [],
            [row("egress", { protocol: "*", destinationPorts: "*" })],
          ),
          nsg("api"),
        ],
        [web, { ...api, vnetId: web.vnetId, hasPrivateEndpoint: true }],
      );
      const plan = planWrites(before, target, {
        pinnedVnets: [
          { id: web.vnetId, addressSpaces: ["10.0.0.0/16"], peerings: [] },
        ],
      });
      expect(plan.steps).toEqual([["nsg:api"], ["subnet:s-api"], ["nsg:web"]]);
      expect(plan.edges).toHaveLength(2);
      expect(plan.edges).toMatchObject([
        {
          before: "nsg:api",
          after: "subnet:s-api",
          wait: "succeeded",
          crossings: [],
        },
        {
          before: "subnet:s-api",
          after: "nsg:web",
          wait: "privateEndpointSettle",
          crossings: [{ witness: { tags: [] } }],
        },
      ]);
    },
  );
  it("uses a peering fact only when both inventories confirm the entire direct peering", () => {
    const peer = {
      remoteVnetId: api.vnetId,
      connected: true,
      allowVirtualNetworkAccess: true,
      coversWholeVnet: true,
    };
    const pinned = [
      { id: web.vnetId, addressSpaces: web.prefixes, peerings: [peer] },
      ...scopes.filter((v) => v.id === api.vnetId),
    ];
    const before = state([
      nsg("web", [], [row("internet", { destination: ["Internet"] })]),
      nsg("api"),
    ]);
    const target = state([nsg("web"), nsg("api", [row("allow")])]);
    expect(
      planWrites(before, target, { pinnedVnets: pinned, observedVnets: pinned })
        .edges,
    ).toEqual([]);
    for (const observedVnets of [
      [],
      scopes,
      [
        {
          ...(pinned[0] as InventoryVnet),
          peerings: [{ ...peer, coversWholeVnet: false }],
        },
      ],
    ]) {
      expect(
        planWrites(before, target, { pinnedVnets: pinned, observedVnets })
          .edges,
      ).toHaveLength(1);
    }
    const probe = state([
      nsg("web", [], [row("probe", { destination: ["AzureLoadBalancer"] })]),
      nsg("api"),
    ]);
    expect(planWrites(probe, target).edges).toEqual([]);
  });
  it("finds a single IPv6 host, transport and boundary port behind an earlier deny", () => {
    const source = { ...web, prefixes: ["2001:db8::/64"] };
    const dest = { ...api, prefixes: ["2001:db8:1::/64"] };
    const allow = row("allow", {
      source: ["2001:db8::ef01"],
      destination: ["2001:db8:1::ffff"],
      sourcePorts: { from: 32000, to: 32002 },
      destinationPorts: [
        { from: 41000, to: 41999 },
        { from: 42000, to: 42000 },
      ],
    });
    const mask = row("earlier", {
      ...allow,
      name: "earlier",
      priority: 100,
      access: "deny",
      destinationPorts: { from: 1, to: 41999 },
    });
    const before = state(
      [nsg("web", [], [allow, mask]), nsg("api")],
      [source, dest],
    );
    const target = state(
      [
        nsg("web"),
        nsg("api", [{ ...allow, sourcePorts: { from: 32002, to: 32500 } }]),
      ],
      [source, dest],
    );
    const evidence = planWrites(before, target).edges[0]?.crossings[0]?.witness;
    expect(evidence).toMatchObject({
      source: "2001:db8::ef01",
      destination: "2001:db8:1::ffff",
      sourcePort: 32002,
      destinationPort: 42000,
      protocol: "Tcp",
    });
    const shield = state(
      [nsg("web", [], [allow, { ...mask, destinationPorts: "*" }]), nsg("api")],
      [source, dest],
    );
    expect(planWrites(shield, target).edges).toEqual([]);
  });
  it("skips unfiltered endpoints and honours per-address ASG membership", () => {
    const host = "10.0.2.231";
    const group = row("asg", {
      destination: ["asg"],
      destinationPartition: ["asg", 0],
    });
    const before = state([nsg("web", [], [group]), nsg("api")]);
    const current = [
      nsg("web"),
      nsg("api", [row("in", { destination: [host] })]),
    ];
    const facts = { asgMembers: new Map([["asg", [host]]]) };
    expect(planWrites(before, state(current), facts).edges).toHaveLength(1);
    expect(
      planWrites(
        before,
        state(current, [web, { ...api, unfilteredEndpointIps: [host] }]),
        facts,
      ).edges,
    ).toEqual([]);
    expect(() => planWrites(before, state(current))).toThrow(/ASG membership/);
  });
  it("proves Terraform close-only from pinned ASGs or IP fallback and batches unresolved selectors", () => {
    const host = "10.0.2.231";
    const group = row("members", {
      source: ["ASG"],
      sourcePartition: ["asg", 0],
    });
    const literal = row("members-ip", { source: [host] });
    const before = nsg("web", [group]);
    const closed = nsg("web");
    const fallback = nsg("web", [literal]);
    const asg = externalAsg(host);
    expect(closes(before, closed, asg)).toBe(true);
    expect(closes(closed, before, asg)).toBe(false);
    expect(closes(before, fallback, asg)).toBe(false); // equivalent selectors
    expect(closes(before, closed)).toBe(false);
    expect(closes(before, closed, { ...asg, members: [] })).toBe(false);
    expect(closes(before, closed, { id: "asg", addresses: [host] })).toBe(
      false,
    );
    expect(closes(fallback, closed)).toBe(true);
    // An unresolved, unchanged destination could mask an opening elsewhere.
    const unknown = row("unknown", {
      destination: ["other"],
      destinationPartition: ["asg", 0],
    });
    expect(
      closes(nsg("web", [group], [unknown]), nsg("web", [], [unknown]), asg),
    ).toBe(false);
  });
  it("proves each closing write on its own and reads the Deployed state once", () => {
    const policies = [nsg("web", [row("ssh")]), nsg("api", [row("ssh")])];
    let reads = 0;
    const deployed: WriteState = {
      ...state(policies),
      get nsgs() {
        reads++;
        return policies;
      },
    };
    const update = (id: string, policy: PlanPolicy | null) => ({
      resourceId: id,
      kind: "updateNsg",
      policy,
    });
    const closing = [update("WEB", nsg("web")), update("api", nsg("api"))];
    const other = [
      update("web", nsg("web", [row("any", { destinationPorts: "*" })])),
      update("web", nsg("web", [row("ssh")])),
      update("web", null),
      update("unknown", nsg("unknown")),
      { ...update("web", nsg("web")), kind: "createNsg" },
    ];
    const proven = closingNsgWrites(deployed, [...other, ...closing], {});
    expect([...proven]).toEqual(closing);
    expect(reads).toBe(1);
    for (const write of [...other, ...closing])
      expect(closesOnlyNsgWrites(deployed, [write], {})).toBe(
        proven.has(write),
      );
    // A Terraform plan may carry a write that changes no traffic.
    const [, unchanged] = other;
    expect(
      closesOnlyNsgWrites(
        deployed,
        [...closing, ...(unchanged ? [unchanged] : [])],
        {},
      ),
    ).toBe(true);
  });
  it("batches a narrower IPv4 allow when the new ASG reference can also match IPv6", () => {
    const host = "10.0.2.231";
    const v6 = "2001:db8::23";
    const before = nsg("web", [
      row("fallback", {
        source: [host, "10.0.2.232"],
        sourcePartition: ["fallback", "servers", 4],
      }),
    ]);
    const group = row("reference", {
      source: ["ASG"],
      sourcePartition: ["asg", 0],
    });
    const next = nsg("web", [group]);
    const asg = externalAsg(host);
    const ipv6Only = { ...asg, ipv6OnlyMemberIds: ["other-nic"] };
    expect(closes(before, next, asg)).toBe(true);
    expect(
      closes(before, nsg("web", [group, row("ipv6", { source: [v6] })]), asg),
    ).toBe(false);
    expect(closes(before, next, ipv6Only)).toBe(false);
    expect(closes(before, next, externalAsg(host, v6))).toBe(false);
    expect(closes(before, nsg("web"), ipv6Only)).toBe(true);
  });
  it("requires observed association content and keeps inert creations first and deletions last", () => {
    const before = state([nsg("old"), nsg("web"), nsg("api")]);
    const target = state([
      nsg("new"),
      nsg("web", [], [row("dns")]),
      nsg("api"),
    ]);
    const plan = planWrites(before, target);
    expect(plan.writes.map((w) => w.kind)).toEqual([
      "createNsg",
      "updateNsg",
      "deleteNsg",
    ]);
    expect(plan.edges).toEqual([]);
    expect(planWrites(target, target).writes).toEqual([]);
    expect(() => planWrites(state([], []), target)).toThrow(
      /deployed association/,
    );
    expect(() => planWrites(state([]), target)).toThrow(
      /associated NSG content/,
    );
  });

  it("agrees with exhaustive first-match changes on small estates, including opposing edges", () => {
    const a = { ...web, prefixes: ["10.0.1.0/30"] };
    const b = { ...api, prefixes: ["10.0.2.0/30"] };
    let seed = 9173;
    function choose(n: number) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * n);
    }
    function rules() {
      return Array.from({ length: 5 }, (_, i) => {
        const low = choose(4);
        return row("r" + String(i), {
          priority: 100 + i,
          access: choose(2) ? "allow" : "deny",
          source: [choose(2) ? "*" : "10.0.1." + String(choose(4))],
          destination: [choose(2) ? "*" : "10.0.2." + String(choose(4))],
          protocol: choose(2) ? "Tcp" : "Udp",
          destinationPorts: { from: low, to: low + choose(4 - low) },
        });
      });
    }
    function allows(
      rows: PolicyRow[],
      src: string,
      dst: string,
      p: string,
      port: number,
    ) {
      return (
        rows.find((r) => {
          const ports = r.destinationPorts;
          return (
            r.protocol === p &&
            (r.source.includes("*") || r.source.includes(src)) &&
            (r.destination.includes("*") || r.destination.includes(dst)) &&
            ports !== "*" &&
            "from" in ports &&
            ports.from <= port &&
            port <= ports.to
          );
        })?.access === "allow"
      );
    }
    const outcomes = new Set<number>();
    for (let example = 0; example < 100; example++) {
      const so = rules(),
        sn = rules(),
        di = rules(),
        dn = rules();
      const expected = new Set<string>();
      for (let i = 0; i < 4; i++)
        for (let j = 0; j < 4; j++)
          for (const proto of ["Tcp", "Udp"])
            for (let port = 0; port < 4; port++) {
              const args: [string, string, string, number] = [
                "10.0.1." + String(i),
                "10.0.2." + String(j),
                proto,
                port,
              ];
              const oldSource = allows(so, ...args),
                newSource = allows(sn, ...args);
              const oldDest = allows(di, ...args),
                newDest = allows(dn, ...args);
              if (
                oldSource !== newSource &&
                oldDest !== newDest &&
                oldSource !== oldDest
              )
                expected.add(oldSource ? "nsg:web" : "nsg:api");
            }
      let actual: string[];
      try {
        actual = planWrites(
          state([nsg("web", [], so), nsg("api", di)], [a, b]),
          state([nsg("web", [], sn), nsg("api", dn)], [a, b]),
        ).edges.map((e) => e.before);
      } catch (e) {
        if (!(e instanceof WriteOrderError)) throw e;
        actual = e.cycle.map((edge) => edge.before);
      }
      expect(new Set(actual)).toEqual(expected);
      outcomes.add(expected.size);
    }
    expect(outcomes).toEqual(new Set([0, 1, 2]));
  });
});

it("updates the NSG ownership tag when a replacement Zone keeps the existing rules and association", () => {
  const policy = nsg("web");
  const before = { ...policy, zoneId: "former" },
    after = { ...policy, zoneId: "replacement" };
  const plan = planWrites(
    state([before], [{ ...web, zoneId: before.zoneId }]),
    state([after], [{ ...web, zoneId: after.zoneId }]),
  );
  expect(plan.writes).toEqual([
    { id: "nsg:web", kind: "updateNsg", resourceId: "web" },
  ]);
});
