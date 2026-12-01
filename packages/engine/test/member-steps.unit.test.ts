import { describe, expect, it } from "vitest";
import {
  MemberStepError,
  memberStepStates,
  planWrites,
  type ManagedAsgState,
  type NicMembership,
  type PlanPolicy,
  type PlanSubnet,
  type PolicyRow,
  type WriteState,
} from "../src/index.js";
import type { InventoryVnet } from "../src/types.js";

const vnet = "v1";
const subnet = (id: string, prefix: string): PlanSubnet => ({
  subnetId: "s-" + id,
  zoneId: id,
  nsgId: id,
  vnetId: vnet,
  prefixes: [prefix],
});
const web = subnet("web", "10.1.1.0/24"),
  app = subnet("app", "10.1.2.0/24"),
  db = subnet("db", "10.1.3.0/24");
const vnets: InventoryVnet[] = [
  { id: vnet, addressSpaces: ["10.1.0.0/16"], peerings: [] },
];

function row(name: string, overrides: Partial<PolicyRow>): PolicyRow {
  return {
    name,
    priority: 2000,
    access: "allow",
    protocol: "Tcp",
    source: ["*"],
    destination: ["*"],
    destinationPorts: "*",
    ...overrides,
  };
}
const denyAll = row("deny-all", {
  priority: 4000,
  access: "deny",
  protocol: "*",
});
const allowOut = row("allow-out", { priority: 100, protocol: "*" });
const fromAsg = (
  name: string,
  asg: string,
  port: number | "*",
  priority: number,
  access: "allow" | "deny" = "allow",
) =>
  row(name, {
    priority,
    access,
    protocol: port === "*" ? "*" : "Tcp",
    source: [asg],
    sourcePartition: ["asg", 1],
    destinationPorts: port === "*" ? "*" : { from: port, to: port },
  });
const toAsg = (name: string, asg: string, priority: number) =>
  row(name, {
    priority,
    access: "deny",
    protocol: "*",
    destination: [asg],
    destinationPartition: ["asg", 1],
  });
function nsg(id: string, inbound: PolicyRow[] = []): PlanPolicy {
  return {
    managedNsgId: id,
    inbound: [...inbound, denyAll],
    outbound: [allowOut, denyAll],
  };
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
const state = (
  nsgs: PlanPolicy[],
  asgs: string[],
  members: NicMembership[],
): WriteState => ({
  nsgs,
  subnets: [web, app, db],
  asgs: asgs.map(group),
  members,
});
const plan = (deployed: WriteState, target: WriteState) =>
  planWrites(deployed, target, { pinnedVnets: vnets, asgMembers: new Map() });

const unchanged = [nsg("web"), nsg("app")];

describe("Member steps (ADR 0024)", () => {
  it("leaves first, writes the NSG between the steps, joins last and deletes the emptied ASG (Example 13)", () => {
    const deployed = state(
      [
        ...unchanged,
        nsg("db", [
          fromAsg("r1", "admins", 3389, 100),
          fromAsg("r2", "batch", 1433, 110),
        ]),
      ],
      ["admins", "batch"],
      [nic("web1", "10.1.1.4", ["admins"]), nic("web2", "10.1.1.5", ["batch"])],
    );
    const target = state(
      [
        ...unchanged,
        nsg("db", [
          fromAsg("r2", "batch", 1433, 110),
          row("r3", {
            priority: 120,
            source: ["10.1.1.0/24"],
            destinationPorts: { from: 443, to: 443 },
          }),
        ]),
      ],
      ["batch"],
      [nic("web2", "10.1.1.5", ["batch"]), nic("app1", "10.1.2.4", ["batch"])],
    );
    const result = plan(deployed, target);
    expect(result.steps).toEqual([
      ["nic1:web1"],
      ["nsg:db"],
      ["nic2:app1"],
      ["asg:admins"],
    ]);
    expect(
      result.writes.map(({ id, kind, step, member }) => ({
        id,
        kind,
        step,
        join: member?.join,
        leave: member?.leave,
      })),
    ).toEqual([
      {
        id: "nic1:web1",
        kind: "updateNic",
        step: 1,
        join: [],
        leave: ["admins"],
      },
      { id: "nsg:db", kind: "updateNsg" },
      {
        id: "nic2:app1",
        kind: "updateNic",
        step: 2,
        join: ["batch"],
        leave: [],
      },
      { id: "asg:admins", kind: "deleteAsg" },
    ]);
    const edges = result.edges.map(({ before, after, wait }) => [
      before,
      after,
      wait,
    ]);
    expect(edges).toEqual(
      expect.arrayContaining([
        ["nic1:web1", "nsg:db", "settle"],
        ["nsg:db", "nic2:app1", "settle"],
        ["nic1:web1", "asg:admins", "succeeded"],
        ["nsg:db", "asg:admins", "succeeded"],
      ]),
    );
  });

  it("moves an interface between ASG objects in two writes and turns the order around under denies", () => {
    const allowRules = [
      fromAsg("rdp", "admins", 3389, 100),
      fromAsg("sql", "batch", 1433, 110),
    ];
    const move = (rules: PolicyRow[]) =>
      plan(
        state(
          [...unchanged, nsg("db", rules)],
          ["admins", "batch"],
          [nic("web2", "10.1.1.5", ["batch"])],
        ),
        state(
          [...unchanged, nsg("db", rules)],
          ["admins", "batch"],
          [nic("web2", "10.1.1.5", ["admins"])],
        ),
      );
    const ordinary = move(allowRules);
    expect(
      ordinary.writes.map((w) => [w.id, w.member?.join, w.member?.leave]),
    ).toEqual([
      ["nic1:web2", [], ["batch"]],
      ["nic2:web2", ["admins"], []],
    ]);
    expect(ordinary.edges.map((e) => [e.before, e.after, e.wait])).toEqual([
      ["nic1:web2", "nic2:web2", "settle"],
    ]);
    const denied = move([
      fromAsg("deny-admins", "admins", "*", 100, "deny"),
      fromAsg("deny-batch", "batch", "*", 110, "deny"),
      row("web", { priority: 200, protocol: "*", source: ["10.1.1.0/24"] }),
    ]);
    expect(
      denied.writes.map((w) => [w.id, w.member?.join, w.member?.leave]),
    ).toEqual([
      ["nic1:web2", ["admins"], []],
      ["nic2:web2", [], ["batch"]],
    ]);
    // At most two writes per network interface, one per member step.
    for (const result of [ordinary, denied])
      expect(result.writes.filter((w) => w.resourceId === "web2")).toHaveLength(
        2,
      );
  });

  it("fails validation when a combination of a step's atoms opens a flow", () => {
    const rules = [
      fromAsg("deny-a", "a", "*", 100, "deny"),
      toAsg("deny-b", "b", 110),
      row("p-to-q", {
        priority: 200,
        protocol: "*",
        source: ["10.1.1.4"],
        destination: ["10.1.3.4"],
      }),
    ];
    const deployed = state(
      [...unchanged, nsg("db", rules)],
      ["a", "b"],
      [nic("p", "10.1.1.4", ["a"]), nic("q", "10.1.3.4", ["b"])],
    );
    const target = state(
      [...unchanged, nsg("db", rules)],
      ["a", "b"],
      [nic("p", "10.1.1.4", []), nic("q", "10.1.3.4", [])],
    );
    let error: unknown;
    try {
      plan(deployed, target);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(MemberStepError);
    expect(error).toMatchObject({
      code: "notOrderable",
      reason: "memberCombination",
      flows: [
        {
          step: 1,
          nics: ["p", "q"],
          witness: { source: "10.1.1.4", destination: "10.1.3.4" },
        },
      ],
    });
  });

  it("tests a last-step leave that is still pending while the target NSG already holds", () => {
    // Leaving x opens ssh under the Deployed NSG, so it goes last. The target
    // allows http for x only, and before the leave x still holds the interface.
    const deployed = state(
      [
        ...unchanged,
        nsg("db", [
          fromAsg("deny-ssh", "x", 22, 100, "deny"),
          row("web", { priority: 200, protocol: "*", source: ["10.1.1.0/24"] }),
        ]),
      ],
      ["x"],
      [nic("n", "10.1.1.4", ["x"])],
    );
    const target = state(
      [...unchanged, nsg("db", [fromAsg("http", "x", 80, 100)])],
      ["x"],
      [nic("n", "10.1.1.4", [])],
    );
    let error: unknown;
    try {
      plan(deployed, target);
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({
      reason: "memberCombination",
      flows: [{ step: 2, nics: ["n"], witness: { destinationPort: 80 } }],
    });
  });

  it("asks to split the Change set above 4,096 combinations for one pair of endpoints", () => {
    const asgs = Array.from({ length: 13 }, (_, i) => "g" + String(i));
    const rules = [
      ...asgs.map((g, i) => fromAsg("deny-" + g, g, 1000 + i, 100 + i, "deny")),
      row("web", { priority: 300, protocol: "*", source: ["10.1.1.0/24"] }),
    ];
    const at = (groups: string[]) =>
      state([...unchanged, nsg("db", rules)], asgs, [
        nic("n", "10.1.1.4", groups),
      ]);
    expect(() => plan(at([]), at(asgs))).toThrow(
      expect.objectContaining({
        reason: "memberCombinationLimit",
        flows: [expect.objectContaining({ step: 1, nics: ["n"] })],
      }),
    );
    // Twelve atoms stay within 2^12 combinations.
    const twelve = asgs.slice(0, 12);
    expect(
      plan(at([]), at(twelve))
        .writes.filter((w) => w.kind === "updateNic")
        .map((w) => [w.id, w.member?.join]),
    ).toEqual([["nic1:n", twelve.toSorted()]]);
  });

  it("creates a Managed ASG empty before its NSG reference and writes no IPv6-only interface", () => {
    const deployed = state([...unchanged, nsg("db")], [], []);
    const target = state(
      [...unchanged, nsg("db", [fromAsg("rdp", "admins", 3389, 100)])],
      ["admins"],
      [
        {
          nicId: "v6",
          environmentId: "env",
          vnetId: vnet,
          ips: ["2001:db8::4"],
          asgs: ["admins"],
        },
        nic("web1", "10.1.1.4", ["admins"]),
      ],
    );
    const result = plan(deployed, target);
    // Under the Deployed NSG contents the join changes no flow, so it goes
    // first and the NSG write opens rdp afterwards.
    expect(result.steps).toEqual([["asg:admins"], ["nic1:web1"], ["nsg:db"]]);
    expect(result.writes.find((w) => w.id === "asg:admins")).toMatchObject({
      kind: "createAsg",
      asg: { id: "admins", location: "westeurope" },
    });
    expect(result.edges.map((e) => [e.before, e.after, e.wait])).toEqual(
      expect.arrayContaining([
        ["asg:admins", "nsg:db", "succeeded"],
        ["asg:admins", "nic1:web1", "succeeded"],
        ["nic1:web1", "nsg:db", "settle"],
      ]),
    );
  });

  it("keeps NSG writes in another VNet free of member steps unless they change a flow of the interface", () => {
    const remote: PlanSubnet = {
      subnetId: "s-remote",
      zoneId: "remote",
      nsgId: "remote",
      vnetId: "v2",
      prefixes: ["10.2.1.0/24"],
    };
    const states = (remoteRules: PolicyRow[], members: NicMembership[]) => ({
      nsgs: [
        ...unchanged,
        nsg("db", [fromAsg("rdp", "admins", 3389, 100)]),
        nsg("remote", remoteRules),
      ],
      subnets: [web, app, db, remote],
      asgs: [group("admins")],
      members,
    });
    const deployed = states([], []);
    const unrelated = plan(
      deployed,
      states(
        [row("other", { priority: 100, source: ["10.9.9.9"] })],
        [nic("web1", "10.1.1.4", ["admins"])],
      ),
    );
    expect(unrelated.edges.map((e) => [e.before, e.after])).toEqual([]);
    const related = plan(
      deployed,
      states(
        [row("web1", { priority: 100, source: ["10.1.1.4"] })],
        [nic("web1", "10.1.1.4", ["admins"])],
      ),
    );
    expect(related.edges.map((e) => [e.before, e.after])).toEqual([
      ["nsg:remote", "nic2:web1"],
    ]);
  });

  it("takes the Deployed members' addresses from the pinned Version after an adopt moved one to another interface", () => {
    // web2 joined x at 10.1.1.5 and an adopt moved it to 10.1.1.9. Azure
    // binds membership to the interface, so web3 brings 10.1.1.5 into x.
    const workload = (name: string, ip: string) => ({
      kind: "nic" as const,
      id: name,
      name,
      vnetId: vnet,
      environmentId: "env",
      managedAsgId: "x",
      addresses: [{ subnetId: web.subnetId, address: ip }],
    });
    const { deployed, target } = memberStepStates(
      {
        asgs: [group("x")],
        members: [
          nic("web2", "10.1.1.5", ["x"]),
          nic("web4", "10.1.1.7", ["x"]),
        ],
      },
      [
        {
          kind: "managedAsg",
          id: "x",
          name: "x",
          workloads: [
            workload("web2", "10.1.1.9"),
            workload("web3", "10.1.1.5"),
          ],
        },
      ],
      {
        subnets: [
          {
            id: web.subnetId,
            vnetId: vnet,
            prefixes: web.prefixes,
            region: "westeurope",
          },
        ],
        networkInterfaces: [
          {
            id: "web4",
            name: "web4",
            ipForwarding: false,
            privateEndpointId: null,
            ipConfigurations: [
              { subnetId: web.subnetId, address: "10.1.1.8" },
              { subnetId: web.subnetId, address: "2001:db8::8" },
            ],
          },
        ],
      },
      new Set(["env"]),
      new Map(),
    );
    expect(deployed.members.map((m) => [m.nicId, m.ips])).toEqual([
      ["web2", ["10.1.1.9"]],
      ["web4", ["10.1.1.8"]],
    ]);
    const result = plan(
      {
        ...state(
          [...unchanged, nsg("db", [fromAsg("sql", "x", 1433, 100)])],
          [],
          [],
        ),
        ...deployed,
      },
      { ...state([...unchanged, nsg("db")], [], []), ...target },
    );
    // Joining web3 opens mssql under the Deployed NSG of db. It waits for
    // the NSG write that removes the rule.
    expect(result.steps).toEqual([["nic1:web4"], ["nsg:db"], ["nic2:web3"]]);
  });

  it("creates an ASG adopted in place that the Version still uses against its adopted state and deletes one it no longer uses", () => {
    const pin = (id: string) => ({
      kind: "managedAsg" as const,
      id,
      name: id,
      workloads: [
        {
          kind: "nic" as const,
          id: "web1",
          name: "web1",
          vnetId: vnet,
          environmentId: "env",
          managedAsgId: id,
          adoptedInPlace: true as const,
          addresses: [{ subnetId: web.subnetId, address: "10.1.1.4" }],
        },
      ],
    });
    const baseline = { kind: "asg" as const, location: null, tags: {} };
    const { deployed, target } = memberStepStates(
      {
        asgs: [group("kept"), group("dropped")],
        members: [nic("web1", "10.1.1.4", ["dropped", "kept"])],
        adopted: [
          { value: group("kept"), baseline },
          { value: group("dropped"), baseline },
        ],
      },
      [pin("kept")],
      { subnets: [] },
      new Set(["env"]),
      new Map(),
    );
    expect(deployed.asgs.map((a) => a.id)).toEqual(["dropped"]);
    expect(target.asgs.map((a) => a.id)).toEqual(["kept"]);
    const policies = [...unchanged, nsg("db")];
    const result = plan(
      { ...state(policies, [], []), ...deployed },
      { ...state(policies, [], []), ...target },
    );
    expect(result.writes.map((w) => w.id).sort()).toEqual(
      ["asg:dropped", "asg:kept", "nic1:web1"].sort(),
    );
  });
});
