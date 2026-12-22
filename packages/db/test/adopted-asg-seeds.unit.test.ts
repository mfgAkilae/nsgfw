import { expect, it } from "vitest";
import type { RuleBase, Workload } from "@nsgfw/model";
import {
  adoptedAsgSeeds,
  adoptsInPlace,
  confirmedMembership,
  currentPins,
  withAdoptedSeeds,
  type HeldMemberRow,
} from "../src/deployment-members.js";

const env = "env";
const vnet = "/subscriptions/s/virtualnetworks/members";
const subnetId = vnet + "/subnets/app";
const legacy = "/subscriptions/s/applicationsecuritygroups/legacy";
const other = "/subscriptions/s/applicationsecuritygroups/other";
const nicId = (name: string) => "/subscriptions/s/networkinterfaces/" + name;
const ip = (name: string) =>
  ({ "app-1": "10.1.1.10", "app-2": "10.1.1.11" })[name];
const workload = (name: string): Workload => ({
  id: nicId(name),
  kind: "nic",
  name,
  environmentId: env,
  vnetId: vnet,
  addresses: [{ subnetId, address: ip(name) ?? "" }],
  managedAsgId: legacy,
  adoptedInPlace: true,
});
const addresses: RuleBase["addresses"] = [
  {
    kind: "managedAsg",
    id: "legacy-hosts",
    name: "Legacy",
    workloads: [workload("app-1")],
  },
];
const inventory = {
  subnets: [{ id: subnetId, vnetId: vnet, prefixes: [], region: "eastus" }],
};
type Observed =
  Parameters<typeof adoptedAsgSeeds>[2]["asgs"] extends Map<string, infer A>
    ? A
    : never;
/** legacy holds app-1 and app-2, untagged and without IPv6 members. */
function catalog(change: (asg: Observed) => void = () => {}) {
  const asg: Observed = {
    id: legacy,
    ipv6OnlyMemberIds: [],
    dualStackMemberIds: [],
    members: ["app-1", "app-2"].map((name) => ({
      id: nicId(name),
      addresses: [{ subnetId, address: ip(name) ?? "" }],
    })),
  };
  change(asg);
  return {
    asgs: new Map([[legacy, asg]]),
    candidates: new Map(
      ["app-1", "app-2"].map((name) => [
        nicId(name),
        {
          workload: workload(name),
          namePattern: "",
          groupId: "",
          zones: [],
        },
      ]),
    ),
  };
}
const arm = new Set([env]);
// app-2 is in another Managed ASG already, under a differently cased id.
const held: HeldMemberRow[] = [
  {
    environment_id: env,
    resource_id: nicId("APP-2"),
    kind: "nic",
    value: {
      nicId: nicId("app-2"),
      environmentId: env,
      vnetId: vnet,
      ips: ["10.1.1.11"],
      asgs: [other],
      region: "westeurope",
    },
    arm_state: { kind: "nic", asgs: [other], managed: [other] },
  },
];

it("seeds an untagged ASG adopted in place with its IPv4 members and keeps their other Managed ASGs", () => {
  expect(adoptsInPlace(addresses, held, arm)).toBe(true);
  const seeds = adoptedAsgSeeds(addresses, inventory, catalog(), held, arm);
  expect(seeds).toEqual([
    {
      environment_id: env,
      resource_id: legacy,
      kind: "asg",
      value: {
        id: legacy,
        environmentId: env,
        vnetId: vnet,
        location: "eastus",
      },
      arm_state: {
        kind: "asg",
        location: "eastus",
        tags: { "nsgfw-managed-by": null },
      },
    },
    {
      environment_id: env,
      resource_id: nicId("app-1"),
      kind: "nic",
      value: {
        nicId: nicId("app-1"),
        environmentId: env,
        vnetId: vnet,
        ips: ["10.1.1.10"],
        asgs: [legacy],
        region: "eastus",
      },
      arm_state: { kind: "nic", asgs: [legacy], managed: [legacy] },
    },
    {
      environment_id: env,
      resource_id: nicId("APP-2"),
      kind: "nic",
      value: {
        nicId: nicId("app-2"),
        environmentId: env,
        vnetId: vnet,
        ips: ["10.1.1.11"],
        asgs: [legacy, other],
        region: "westeurope",
      },
      arm_state: {
        kind: "nic",
        asgs: [legacy, other],
        managed: [legacy, other],
      },
    },
  ]);
  // In memory the seeded row replaces the held one.
  expect(
    withAdoptedSeeds(held, seeds).map((r) => [r.kind, r.resource_id]),
  ).toEqual([
    ["asg", legacy],
    ["nic", nicId("app-1")],
    ["nic", nicId("APP-2")],
  ]);
});

const pool =
  "/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachineScaleSets/pool/virtualMachines/0/networkInterfaces/pool-nic";

it("seeds an ASG adopted in place without the scale-set interface that joined it, also with an IPv6 IP configuration", () => {
  const scaled = (change?: (asg: Observed) => void) =>
    adoptedAsgSeeds(
      addresses,
      inventory,
      catalog((a) => {
        a.members.push({
          id: pool,
          addresses: [{ subnetId, address: "10.1.1.12" }],
        });
        change?.(a);
      }),
      held,
      arm,
    );
  const seeds = adoptedAsgSeeds(addresses, inventory, catalog(), held, arm);
  expect(seeds).toHaveLength(3);
  expect(scaled()).toEqual(seeds);
  expect(
    scaled((a) => {
      a.dualStackMemberIds = [pool];
      a.ipv6OnlyMemberIds = [pool.replace("/0/", "/1/")];
    }),
  ).toEqual(seeds);
  // It alone does not prove that the ASG is the adopted one.
  expect(
    scaled((a) => {
      a.members = a.members.slice(2);
    }),
  ).toEqual([]);
});

it("counts no membership of a scale-set interface an earlier release seeded as Deployed", () => {
  const row = held[0];
  if (row?.kind !== "nic") throw Error("Missing row");
  const seeded: HeldMemberRow = {
    ...row,
    resource_id: pool,
    value: { ...row.value, nicId: pool.toLowerCase() },
  };
  expect(confirmedMembership([row, seeded]).members).toEqual([row.value]);
});

it.each([
  [
    "someone tagged it",
    catalog((a) => {
      a.owner = "other-instance";
    }),
    held,
  ],
  [
    "it holds a private endpoint",
    catalog((a) => {
      const [first] = a.members;
      if (first) first.privateEndpoint = true;
    }),
    held,
  ],
  [
    "it holds an IPv6-only member",
    catalog((a) => {
      a.ipv6OnlyMemberIds = [nicId("app-2")];
    }),
    held,
  ],
  [
    "it holds a dual-stack member",
    catalog((a) => {
      a.dualStackMemberIds = [nicId("app-2")];
    }),
    held,
  ],
  [
    "the observation does not show dual-stack members",
    catalog((a) => {
      delete a.dualStackMemberIds;
    }),
    held,
  ],
  [
    "it holds none of the pinned members",
    catalog((a) => {
      a.members = a.members.slice(1);
    }),
    held,
  ],
  [
    "the tool holds a row for it",
    catalog(),
    [
      ...held,
      {
        environment_id: env,
        resource_id: legacy,
        kind: "asg" as const,
        value: { id: legacy, environmentId: env, vnetId: vnet, location: null },
        arm_state: { kind: "asg" as const, location: null, tags: {} },
      },
    ],
  ],
])("seeds nothing when %s", (_, observed, rows) => {
  expect(adoptedAsgSeeds(addresses, inventory, observed, rows, arm)).toEqual(
    [],
  );
});

it("seeds nothing outside ARM Environments", () => {
  expect(adoptsInPlace(addresses, held, new Set())).toBe(false);
  expect(
    adoptedAsgSeeds(addresses, inventory, catalog(), held, new Set()),
  ).toEqual([]);
});

it("releases a Deployed ASG of a subscription that left until its new Environment holds or pins it", () => {
  const asg = {
    id: legacy,
    environmentId: env,
    vnetId: vnet,
    location: "eastus",
  };
  const pins = (
    owner: string | undefined,
    pinned: string[],
    deployed: string = env,
  ) => {
    const { addresses: current, released } = currentPins(
      [
        {
          kind: "managedAsg",
          id: "legacy-hosts",
          name: "Legacy",
          workloads: pinned.map((environmentId) => ({
            ...workload("app-1"),
            environmentId,
          })),
        },
      ],
      [],
      owner ? [{ id: "s", environmentId: owner }] : [],
      [{ ...asg, environmentId: deployed }],
    );
    return {
      pins: current.flatMap((o) =>
        o.kind === "managedAsg" ? o.workloads.map((w) => w.environmentId) : [],
      ),
      released: [...released],
    };
  };
  expect(pins(env, [env])).toEqual({ pins: [env], released: [] });
  expect(pins(undefined, [env])).toEqual({ pins: [env], released: [legacy] });
  expect(pins(undefined, [])).toEqual({ pins: [], released: [legacy] });
  // Another Environment holds the subscription, but not the row yet.
  expect(pins("new", [env])).toEqual({ pins: [env], released: [legacy] });
  expect(pins("new", [env, "new"])).toEqual({
    pins: ["new", "new"],
    released: [],
  });
  expect(pins("new", [env], "new")).toEqual({ pins: ["new"], released: [] });
});
