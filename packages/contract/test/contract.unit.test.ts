import { describe, expect, it } from "vitest";
import { armSecurityRules, type ManagedNsg, type NsgRule } from "@nsgfw/engine";
import { renderDataContracts, type ContractTarget } from "../src/index.js";

const group =
  "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/Example";
const network = group + "/providers/Microsoft.Network/";
const nsgId = network + "networkSecurityGroups/Web";
const asgId = network + "applicationSecurityGroups/App";
const subnetId = network + "virtualNetworks/Vnet/subnets/Web";
const nicId = network + "networkInterfaces/App01";
const deny: NsgRule = {
  name: "nsgfw-default",
  priority: 4096,
  protocol: "*",
  source: ["*"],
  destination: ["*"],
  sourcePorts: "*",
  destinationPorts: "*",
  access: "deny",
  origin: { kind: "system", element: "denyAll" },
};
const packed: NsgRule = {
  ...deny,
  name: "nsgfw-order-a",
  priority: 2000,
  protocol: "Tcp",
  access: "allow",
  sourcePartition: ["prefix", 4],
  destinationPartition: ["asg", 0],
  source: ["10.2.0.0/24", "10.1.0.0/24"],
  destination: [asgId],
  destinationPorts: [
    { from: 8000, to: 8099 },
    { from: 443, to: 443 },
  ],
  description: "Rule A",
  origin: { kind: "rule", ruleId: "a" },
};
const policy: ManagedNsg = {
  managedNsgId: nsgId,
  zoneId: "web",
  inbound: [deny, packed],
  outbound: [{ ...deny, name: "nsgfw-default-out" }],
};
const webNsg = {
  policy,
  location: "eastus",
  contentVersion: 3,
  flushConnection: false,
  importExisting: true,
};
const root = {
  root: "workloads/test",
  nsgs: [webNsg],
  asgs: [
    { id: asgId, location: "eastus", contentVersion: 1, importExisting: true },
  ],
  subnetAssociations: [{ subnetId, managedNsgId: nsgId }],
  asgMemberships: [{ asgId, networkInterfaceId: nicId, importExisting: true }],
};
const target: ContractTarget = {
  instanceId: "test-instance",
  engineVersion: "1",
  revision: "step-3",
  roots: [root],
};
describe("Data contract v1", () => {
  it("renders an External ASG NSG selector without Terraform ownership or membership resources", () => {
    const files = renderDataContracts({
      ...target,
      roots: [{ ...root, asgs: [], asgMemberships: [] }],
    });
    const content = files[root.root + "/nsgfw.contract.json"];
    if (!content) throw new Error("Missing expected file");
    expect(JSON.parse(content) as unknown).toMatchObject({
      asgs: {},
      asgMemberships: {},
      nsgs: {
        [nsgId.toLowerCase()]: {
          securityRules: armSecurityRules(policy),
        },
      },
    });
  });
  it("uses the same ARM rule properties for all providers and stable ordered UTF-8 bytes", () => {
    const file = "workloads/test/nsgfw.contract.json",
      files = renderDataContracts(target);
    const content = files[file];
    if (!content) throw new Error("Missing expected file");
    expect(Object.keys(files)).toEqual([file]);
    expect(content.endsWith("\n") && !content.includes("\r")).toBe(true);
    expect(content).toMatchSnapshot();
    const expectedRule = {
      name: "nsgfw-order-a",
      properties: {
        priority: 2000,
        direction: "Inbound",
        access: "Allow",
        protocol: "Tcp",
        sourcePortRange: "*",
        sourceAddressPrefixes: ["10.1.0.0/24", "10.2.0.0/24"],
        destinationApplicationSecurityGroups: [{ id: asgId }],
        destinationPortRanges: ["443", "8000-8099"],
        description: "Rule A",
      },
    };
    expect(armSecurityRules(policy)[0]).toEqual(expectedRule);
    expect(JSON.parse(content) as unknown).toMatchObject({
      contractVersion: 1,
      revision: "step-3",
      engineVersion: "1",
      nsgs: {
        [nsgId.toLowerCase()]: {
          name: "Web",
          resourceGroupId: group,
          flushConnection: false,
          tags: {
            "nsgfw-managed-by": "test-instance",
            "nsgfw-zone": "web",
            "nsgfw-version": "3",
          },
          securityRules: [
            expectedRule,
            armSecurityRules(policy)[1],
            armSecurityRules(policy)[2],
          ],
        },
      },
      subnetAssociations: {
        [subnetId.toLowerCase()]: { subnetId, nsgKey: nsgId.toLowerCase() },
      },
      asgs: {
        [asgId.toLowerCase()]: { name: "App", tags: { "nsgfw-version": "1" } },
      },
      asgMemberships: {
        [(nicId + "|" + asgId).toLowerCase()]: {
          networkInterfaceId: nicId,
          asgKey: asgId.toLowerCase(),
        },
      },
      imports: {
        nsgs: { [nsgId.toLowerCase()]: nsgId },
        asgs: { [asgId.toLowerCase()]: asgId },
        asgMemberships: {
          [(nicId + "|" + asgId).toLowerCase()]: nicId + "|" + asgId,
        },
      },
    });
    const permuted = {
      ...packed,
      source: [...packed.source].reverse(),
      destinationPorts: [
        { from: 443, to: 443 },
        { from: 8000, to: 8099 },
      ],
    };
    expect(
      renderDataContracts({
        ...target,
        roots: [
          {
            ...root,
            nsgs: [
              { ...webNsg, policy: { ...policy, inbound: [permuted, deny] } },
            ],
          },
        ],
      }),
    ).toEqual(files);
  });
  it("puts multiple source ASGs, a service tag and an IPv6 fallback in their ARM fields", () => {
    const otherAsg = network + "applicationSecurityGroups/Api";
    const rule = {
      ...packed,
      source: [asgId, otherAsg],
      sourcePartition: ["asg", 0] as const,
      destination: ["Storage.EastUS"],
      destinationPartition: ["tag", "Storage.EastUS"] as const,
      destinationPorts: { from: 443, to: 443 },
    };
    const ipv6 = {
      ...rule,
      name: "nsgfw-ipv6",
      priority: 2001,
      source: ["2001:db8::1/128"],
      sourcePartition: ["fallback", "app", 6] as const,
    };
    const rules = armSecurityRules({
      ...policy,
      inbound: [ipv6, rule],
      outbound: [],
    });
    expect(rules[0]?.properties).toMatchObject({
      sourceApplicationSecurityGroups: [{ id: otherAsg }, { id: asgId }],
      destinationAddressPrefix: "Storage.EastUS",
      destinationPortRange: "443",
    });
    expect(rules[1]?.properties).toMatchObject({
      sourceAddressPrefix: "2001:db8::1/128",
    });
    expect(rules[1]?.properties).not.toHaveProperty(
      "sourceApplicationSecurityGroups",
    );
  });
  it("writes whole independent roots, orders their paths and changes only the revision for a retry", () => {
    const empty = {
      root: ".",
      nsgs: [],
      asgs: [],
      subnetAssociations: [],
      asgMemberships: [],
    };
    const ordered = renderDataContracts({ ...target, roots: [root, empty] }),
      reversed = renderDataContracts({ ...target, roots: [empty, root] });
    expect(Object.keys(ordered)).toEqual([
      "nsgfw.contract.json",
      "workloads/test/nsgfw.contract.json",
    ]);
    expect(JSON.stringify(ordered)).toBe(JSON.stringify(reversed));
    expect(ordered["nsgfw.contract.json"]).toBe(
      JSON.stringify(
        {
          contractVersion: 1,
          revision: "step-3",
          engineVersion: "1",
          nsgs: {},
          subnetAssociations: {},
          asgs: {},
          asgMemberships: {},
          imports: { nsgs: {}, asgs: {}, asgMemberships: {} },
        },
        null,
        2,
      ) + "\n",
    );
    const next = renderDataContracts({
      ...target,
      revision: "retry-1",
      roots: [root, empty],
    });
    expect(next["workloads/test/nsgfw.contract.json"]).toBe(
      ordered["workloads/test/nsgfw.contract.json"]?.replace(
        '"step-3"',
        '"retry-1"',
      ),
    );
  });
  it("rejects duplicate ownership, incomplete targets and paths outside the repository", () => {
    for (const bad of [
      "../shared",
      "/outside",
      "C:/outside",
      "one//two",
      "x/./y",
    ])
      expect(() =>
        renderDataContracts({ ...target, roots: [{ ...root, root: bad }] }),
      ).toThrow("Invalid Terraform root");
    expect(() =>
      renderDataContracts({
        ...target,
        roots: [root, { ...root, root: "another" }],
      }),
    ).toThrow("Duplicate Data contract target");
    expect(() =>
      renderDataContracts({ ...target, roots: [{ ...root, nsgs: [] }] }),
    ).toThrow("NSG is missing");
    expect(() =>
      renderDataContracts({ ...target, roots: [{ ...root, asgs: [] }] }),
    ).toThrow("Managed ASG is missing");
    expect(() =>
      armSecurityRules({
        ...policy,
        outbound: [{ ...deny, name: "NSGFW-DEFAULT" }],
      }),
    ).toThrow("Ambiguous");
  });
});
