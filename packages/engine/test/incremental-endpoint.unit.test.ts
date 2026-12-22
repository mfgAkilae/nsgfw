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

// The deny's destination packs into one row per ASG object besides the row of
// Zone db. A member that no NSG filters keeps its own row outside Zones.
describe("incremental translation when one row of a destination leaves the Zones", () => {
  const unfiltered = {
    id: "subnet-pe",
    vnetId: "spoke2",
    region: "westeurope",
    prefixes: ["10.2.9.0/24"],
    asgUnsupported: false,
    privateEndpointIps: ["10.2.9.4"],
    privateEndpointNetworkPolicies: "Disabled" as const,
  };
  const endpoint = (subnetId: string, address: string): Workload => ({
    id: `pe-${subnetId}`,
    kind: "privateEndpoint",
    name: subnetId,
    environmentId: "example",
    vnetId: "spoke2",
    addresses: [{ subnetId, address }],
  });
  const nic: Workload = {
    id: "nic-outside",
    kind: "nic",
    name: "outside",
    environmentId: "example",
    vnetId: "spoke2",
    managedAsgId: "asg-servers-spoke2",
    addresses: [{ subnetId: "subnet-pe", address: "10.2.9.5" }],
  };

  it.each([
    {
      shape: "an ASG object outside Zones and the Zone itself",
      webVnet: "spoke1",
      destination: ["db", "servers"],
      members: [endpoint("subnet-pe", "10.2.9.4")],
      kept: [["10.2.9.4"]],
      row: ["10.2.3.0/24"],
    },
    {
      // web writes the ASG reference and the endpoint's IP as separate rows.
      // For a Zone in another VNet they share one row outside Zones.
      shape: "the IP fallback beside an ASG reference",
      webVnet: "spoke2",
      destination: ["servers"],
      members: [nic, endpoint("subnet-db", "10.2.3.250")],
      kept: [["asg-servers-spoke2"]],
      row: ["10.2.3.250"],
    },
  ])(
    "follows the policy of the endpoint subnet with $shape",
    ({ webVnet, destination, members, kept, row }) => {
      const web = zone("web", "10.1.1.0/24", webVnet);
      const base = ruleBaseSchema.parse({
        ...estate(),
        zones: [web, zone("db", "10.2.3.0/24", "spoke2")],
        addresses: [
          {
            kind: "managedAsg",
            id: "servers",
            name: "servers",
            workloads: members,
          },
        ],
        rules: [{ ...rule("deny", "web", "db"), destination, action: "deny" }],
      });
      const inventory = (policy: "Enabled" | "Disabled") => {
        const pinned = facts(true);
        return {
          ...pinned,
          subnets: [
            ...present(pinned.subnets).map((s) => ({
              ...s,
              region: "westeurope",
              ...(s.id === "subnet-web" && { vnetId: webVnet }),
              ...(s.id === "subnet-db" && {
                privateEndpointNetworkPolicies: policy,
              }),
            })),
            unfiltered,
          ],
        };
      };
      const denies = (nsgs: readonly ManagedNsg[]) =>
        userRows(present(nsgs.find((n) => n.zoneId === "web")).outbound)
          .map((r) => r.destination)
          .sort();
      const filtered = createTranslationSnapshot(base, inventory("Enabled"));
      expect(denies(filtered.nsgs)).toEqual(kept);

      const open = translateIncremental(filtered, base, inventory("Disabled"));
      expect(denies(open.snapshot.nsgs)).toEqual([...kept, row].sort());
      expect(open.snapshot.nsgs).toEqual(
        translateWithDiagnostics(base, inventory("Disabled"), filtered.nsgs)
          .nsgs,
      );
      expect(open.preview.affectedZoneIds).toEqual(["db", "web"]);

      const closed = translateIncremental(
        open.snapshot,
        base,
        inventory("Enabled"),
      );
      expect(denies(closed.snapshot.nsgs)).toEqual(kept);
    },
  );
});
