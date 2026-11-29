import { expect, it } from "vitest";
import { ruleBaseSchema } from "@nsgfw/model";
import { importFixture } from "../../../e2e/onboarding-fixture.js";
import { driftFlowPreview } from "../src/drift-flow-preview.js";

it("compares both subnet association directions, equivalent policies and missing evidence", () => {
  const network = importFixture(),
    source = network.nsgs?.[0],
    subnet = network.subnets.find((s) => s.name === "adopt");
  if (!source || !subnet) throw Error("Missing fixture NSG");
  const zone = ruleBaseSchema.shape.zones.element.parse({
    id: "app",
    name: "App",
    environmentId: "aaa00000-0000-4000-8000-000000000001",
    vnetId: subnet.vnetId,
    subnetId: subnet.id,
    managedNsgId: source.id,
    prefixes: subnet.prefixes,
    settings: {
      egressPosture: "strict",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: true,
        outboundToVirtualNetwork: true,
        outboundToInternet: true,
      },
    },
  });
  function compare(before: string | null, after: string | null) {
    return driftFlowPreview(
      zone,
      zone.subnetId,
      network,
      subnet ?? null,
      { kind: "subnet", nsgId: after },
      [
        {
          field: "networkSecurityGroup",
          deployed: JSON.stringify(after),
          azure: JSON.stringify(before),
        },
      ],
    );
  }
  expect(compare(null, source.id)).toBeUndefined();
  subnet.nsgId = null;
  source.subnetIds = [];
  expect(compare(null, source.id)).toEqual(
    expect.arrayContaining([expect.objectContaining({ opens: false })]),
  );
  subnet.nsgId = source.id;
  source.subnetIds = [subnet.id];
  expect(compare(source.id, null)).toEqual(
    expect.arrayContaining([expect.objectContaining({ opens: true })]),
  );
  expect(compare(source.id, source.id)).toEqual([]);
  expect(compare(source.id + "/unknown", null)).toBeUndefined();
  const changedRule = source.rules[0];
  if (!changedRule) throw Error("Missing rule");
  const target = {
    kind: "nsg" as const,
    location: "eastus",
    flushConnection: false,
    tags: {},
    rules: structuredClone(source.rules),
  };
  const deltas = [
    {
      field: "securityRules/" + changedRule.name.toLowerCase(),
      deployed: JSON.stringify(changedRule.properties),
      azure: JSON.stringify({ ...changedRule.properties, access: "Deny" }),
    },
  ];
  const preview = (id = source.id) =>
    driftFlowPreview(zone, id, network, subnet, target, deltas);
  expect(preview()).toBeUndefined();
  changedRule.properties.access = "Deny";
  expect(
    preview()
      ?.filter((flow) => flow.opens)
      .map((flow) => flow.flow),
  ).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/inbound .* → 10\.26\.10\./),
    ]),
  );
  expect(
    driftFlowPreview(
      zone,
      source.id,
      network,
      { ...subnet, nsgId: null },
      target,
      deltas,
    ),
  ).toBeUndefined();
  expect(
    driftFlowPreview(
      zone,
      source.id,
      network,
      { ...subnet, prefixes: ["192.0.2.0/24"] },
      target,
      deltas,
    ),
  ).toBeUndefined();
  expect(preview(source.id + "-peer")).toBeUndefined();
  subnet.nsgId = null;
  expect(preview()).toBeUndefined();
  subnet.nsgId = source.id;
  source.subnetIds = [];
  expect(preview()).toBeUndefined();
  source.subnetIds = [subnet.id];
  source.nicIds = ["peer-nic"];
  expect(preview()).toBeUndefined();
  source.nicIds = [];
  subnet.prefixes = ["10.99.0.0/24"];
  expect(preview()).toBeUndefined();
  subnet.prefixes = zone.prefixes;
  subnet.vnetId += "-peer";
  expect(preview()).toBeUndefined();
});
