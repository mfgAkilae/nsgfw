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
    return driftFlowPreview(zone, network, { kind: "subnet", nsgId: after }, [
      {
        field: "networkSecurityGroup",
        deployed: JSON.stringify(after),
        azure: JSON.stringify(before),
      },
    ]);
  }
  expect(compare(null, source.id)).toEqual(
    expect.arrayContaining([expect.objectContaining({ opens: false })]),
  );
  expect(compare(source.id, null)).toEqual(
    expect.arrayContaining([expect.objectContaining({ opens: true })]),
  );
  expect(compare(source.id, source.id)).toEqual([]);
  expect(compare(source.id + "/unknown", null)).toBeUndefined();
});
