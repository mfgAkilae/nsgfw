import { ruleBaseSchema, type Workload } from "@nsgfw/model";
import { describe, expect, it } from "vitest";
import {
  createTranslationSnapshot,
  translateIncremental,
  translateWithDiagnostics,
  type ManagedNsg,
  type PlacementInventory,
} from "../src/index.js";
import { present, rule, zone } from "./preview-fixture.js";

const userRows = <T extends { origin: { kind: string } }>(rows: readonly T[]) =>
  rows.filter((r) => r.origin.kind === "rule");

// Zone web (spoke1) denies traffic to the ASG object servers, whose only
// member is a network interface in Zone db (spoke2). On web the far side is
// the member's IP, because the Managed ASG lives in another VNet.
function estate() {
  const web = zone("web", "10.1.1.0/24", "spoke1");
  const db = zone("db", "10.2.3.0/24", "spoke2");
  const member: Workload = {
    id: "nic-db1",
    kind: "nic",
    name: "db1",
    environmentId: "example",
    vnetId: "spoke2",
    managedAsgId: "asg-servers-spoke2",
    addresses: [{ subnetId: db.subnetId, address: "10.2.3.4" }],
  };
  return ruleBaseSchema.parse({
    zones: [web, db],
    addresses: [
      {
        kind: "managedAsg",
        id: "servers",
        name: "servers",
        workloads: [member],
      },
    ],
    services: [],
    serviceGroups: [],
    rules: [{ ...rule("deny", "web", "servers"), action: "deny" }],
  });
}

function facts(endpointInDb: boolean): PlacementInventory {
  return {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
    vnets: [
      { id: "spoke1", addressSpaces: ["10.1.0.0/16"], peerings: [] },
      { id: "spoke2", addressSpaces: ["10.2.0.0/16"], peerings: [] },
    ],
    subnets: [
      {
        id: "subnet-web",
        vnetId: "spoke1",
        prefixes: ["10.1.1.0/24"],
        asgUnsupported: false,
        privateEndpointIps: [],
      },
      {
        id: "subnet-db",
        vnetId: "spoke2",
        prefixes: ["10.2.3.0/24"],
        asgUnsupported: false,
        // An endpoint whose subnet applies the NSG to it. Its presence alone
        // turns db's ASG references into the IP fallback (Step 3).
        privateEndpointIps: endpointInDb ? ["10.2.3.250"] : [],
        privateEndpointNetworkPolicies: "Enabled",
      },
    ],
  };
}

describe("incremental translation after a private endpoint change in another Zone", () => {
  it.each([
    ["removed", true, false],
    ["added", false, true],
  ])(
    "equals a full translation when an endpoint is %s in the destination Zone",
    (_, before, after) => {
      const base = estate();
      const previous = createTranslationSnapshot(base, facts(before));
      const full = translateWithDiagnostics(base, facts(after), previous.nsgs);
      const step = translateIncremental(previous, base, facts(after));
      const outbound = (nsgs: readonly ManagedNsg[]) =>
        userRows(present(nsgs.find((n) => n.zoneId === "web")).outbound).map(
          (r) => [r.name, r.access, r.destination],
        );
      // The deny on web's outbound side depends on how db writes the same
      // deny inbound: as the member's IP (counted as enforced) or as an ASG
      // reference (not counted). web itself is unchanged.
      expect(outbound(step.snapshot.nsgs)).toEqual(outbound(full.nsgs));
      expect(step.snapshot.nsgs).toEqual(full.nsgs);
    },
  );
});
