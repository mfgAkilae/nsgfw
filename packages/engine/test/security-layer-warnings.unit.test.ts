import { expect, it } from "vitest";
import type { AdminLayerRule, LayerRule, Zone } from "@nsgfw/model";
import { securityLayerWarnings } from "../src/security-layer-warnings.js";
import type { ManagedNsg } from "../src/types.js";

const zone: Zone = {
  id: "app",
  name: "App zone",
  environmentId: "env",
  vnetId: "vnet",
  subnetId: "subnet",
  managedNsgId: "nsg",
  prefixes: ["10.0.0.0/24"],
  settings: {
    egressPosture: "strict",
    inheritedDefaults: {
      inboundFromVirtualNetwork: false,
      outboundToVirtualNetwork: false,
      outboundToInternet: false,
    },
    extraPrefixes: [],
  },
};
const nsg = {
  zoneId: zone.id,
  managedNsgId: zone.managedNsgId,
  inbound: [
    {
      origin: { kind: "rule", ruleId: "https" },
      name: "https",
      description: "Allow HTTPS",
      priority: 1000,
      access: "allow",
      protocol: "Tcp",
      source: ["192.0.2.0/24"],
      destination: ["10.0.0.0/24"],
      sourcePorts: "*",
      destinationPorts: { from: 443, to: 443 },
      sourcePartition: ["prefix", 4],
      destinationPartition: ["prefix", 4],
    },
  ],
  outbound: [],
} satisfies ManagedNsg;
const nic: LayerRule = {
  direction: "inbound",
  id: "nic-https",
  name: "NIC deny HTTPS",
  priority: 100,
  action: "Deny",
  protocol: "Tcp",
  sources: [{ kind: "prefix", value: "192.0.2.0/24" }],
  destinations: [{ kind: "prefix", value: "10.0.0.0/24" }],
  sourcePorts: ["*"],
  destinationPorts: ["443"],
  defaultRule: false,
};
const admin: AdminLayerRule = {
  ...nic,
  id: "admin-https",
  managerId: "manager",
  groupIds: [],
  action: "AlwaysAllow",
};
const stamp = {
  attemptedAt: "2026-11-28T12:00:00Z",
  observedAt: "2026-11-28T12:00:00Z",
};
function check(
  facts: AdminLayerRule[] | null,
  status: "applies" | "exempt" | "unknown" = "applies",
  nicRules = [nic],
  target: ManagedNsg = nsg,
) {
  return securityLayerWarnings(
    target,
    zone,
    {
      avnmApplicability: { status, observedAt: stamp.observedAt },
      avnm: facts
        ? { status: "complete", ...stamp, facts }
        : { status: "unavailable", ...stamp },
      nic: {
        status: "complete",
        ...stamp,
        facts: {
          interfaceCount: 1,
          groups: [{ id: "nic-nsg", interfaceIds: ["nic"], rules: nicRules }],
        },
      },
    },
    "https",
  ).map((w) => w.params.layer);
}

it("evaluates the NIC only for traffic that remains after AVNM", () => {
  expect(check([])).toEqual(["nic"]);
  expect(check([admin])).toEqual([]);
  expect(check([{ ...admin, action: "Deny" }])).toEqual(["avnm"]);
  expect(check([{ ...admin, action: "Allow" }])).toEqual(["nic"]);
  const partial = [{ kind: "prefix", value: "192.0.2.0/25" }] as const;
  expect(check([{ ...admin, sources: [...partial] }])).toEqual(["nic"]);
  expect(check([{ ...admin, action: "Deny", sources: [...partial] }])).toEqual([
    "avnm",
    "nic",
  ]);
});

it("honors only proven first-match AVNM Allow exceptions", () => {
  const allow: AdminLayerRule = {
    ...admin,
    id: "exception",
    priority: 90,
    action: "Allow",
  };
  const uncertain = [
    { kind: "networkGroup", value: "unknown-sources" },
  ] as const;
  const partialAllow = {
    ...allow,
    sources: [{ kind: "prefix" as const, value: "192.0.2.0/25" }],
  };
  expect(check([admin, allow])).toEqual(["nic"]);
  expect(check([admin, partialAllow])).toEqual(["nic"]);
  expect(check([admin, { ...allow, priority: admin.priority }])).toEqual([]);
  expect(check([admin, { ...allow, priority: 110 }])).toEqual([]);
  expect(check([admin, { ...allow, sources: [...uncertain] }])).toEqual([]);
  expect(check([{ ...admin, sources: [...uncertain] }, allow])).toEqual([
    "nic",
  ]);
  expect(check([admin, { ...allow, managerId: "another-manager" }])).toEqual(
    [],
  );
  expect(
    check([admin, allow, { ...admin, id: "earliest", priority: 80 }]),
  ).toEqual([]);
  expect(check([{ ...admin, action: "Deny", flag: "unconfirmed" }])).toEqual(
    [],
  );
});

it("requires subnet applicability, complete AVNM facts and a proven NIC match", () => {
  expect(check(null)).toEqual([]);
  expect(check([{ ...admin, action: "Deny" }], "unknown")).toEqual([]);
  expect(check([{ ...admin, action: "Deny" }], "exempt")).toEqual(["nic"]);
  expect(check(null, "exempt")).toEqual(["nic"]);
  const singleHost = [{ kind: "prefix" as const, value: "10.0.0.5/32" }];
  expect(check([], "applies", [{ ...nic, destinations: singleHost }])).toEqual(
    [],
  );
  expect(check([{ ...admin, destinations: singleHost }])).toEqual([]);
  expect(
    check([], "applies", [
      { ...nic, id: "earlier-allow", action: "Allow", priority: 90 },
      nic,
    ]),
  ).toEqual([]);
  const [subnetAllow] = nsg.inbound;
  if (!subnetAllow) throw new Error("Missing subnet Allow fixture");
  expect(
    check([], "applies", [nic], {
      ...nsg,
      inbound: [
        {
          ...subnetAllow,
          priority: 900,
          access: "deny",
          origin: { kind: "rule", ruleId: "earlier" },
        },
        subnetAllow,
      ],
    }),
  ).toEqual([]);
});
