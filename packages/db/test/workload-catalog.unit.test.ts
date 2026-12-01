import { expect, it } from "vitest";
import type { Zone } from "@nsgfw/model";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import { coverageFromGrants } from "../src/coverage-access.js";
import {
  catalogOf,
  workloadReader,
  type CatalogEnvironment,
} from "../src/managed-asg.js";
import {
  referenceCatalog,
  referenceReadableWorkload,
} from "./reference/workload-catalog.js";

function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
}

const subscription = (i: number) =>
  "/subscriptions/0000000" + String(i) + "-0000-0000-0000-000000000000";
const network = (s: number, group: string) =>
  subscription(s) +
  "/resourceGroups/" +
  group +
  "/providers/Microsoft.Network/";

/** Two Environments with several VNets each, peered pairwise. Subnets reuse
 * prefixes across VNets and Environments, some hold IPv6 prefixes, and one
 * VNet lies in a subscription outside its Environment. */
function estate(nics: number, seed: number) {
  const next = random(seed);
  const pick = <T>(values: readonly T[]) =>
    values[Math.floor(next() * values.length)] as T;
  const environments: CatalogEnvironment[] = [];
  const subnetIds: string[] = [];
  for (let e = 0; e < 2; e++) {
    const vnets: NetworkObservation["vnets"] = [];
    const subnets: NetworkObservation["subnets"] = [];
    for (let v = 0; v < 4; v++) {
      const s = v === 3 ? 9 : e;
      const id =
        network(s, "rg-" + String(v)) + "virtualNetworks/vnet-" + String(v);
      vnets.push({
        id: v % 2 ? id.toUpperCase() : id,
        name: "vnet-" + String(v),
        region: pick(["westeurope", "northeurope"]),
        addressSpaces: [
          "10." + String(v) + ".0.0/16",
          "fd00:" + String(v) + "::/48",
        ],
        peerings: [
          {
            remoteVnetId:
              network(e, "rg-" + String((v + 1) % 4)) +
              "virtualNetworks/vnet-" +
              String((v + 1) % 4),
            connected: true,
            allowVirtualNetworkAccess: true,
            coversWholeVnet: true,
          },
        ],
      });
      for (let n = 0; n < 6; n++) {
        const subnet = id + "/subnets/s" + String(n);
        subnetIds.push(subnet);
        subnets.push({
          id: n === 2 ? subnet.toUpperCase() : subnet,
          name: "s" + String(n),
          vnetId: id,
          region: "westeurope",
          prefixes:
            n === 5
              ? ["fd00:" + String(v) + ":" + String(n) + "::/64"]
              : ["10." + String(v) + "." + String(n) + ".0/24"],
          nsgId: null,
          privateEndpointNetworkPolicies: "Disabled",
          privateEndpointIps: [],
          reasons: [],
        });
      }
    }
    const ipConfiguration = () => {
      const subnet = pick(subnets);
      return {
        subnetId: next() < 0.2 ? subnet.id.toUpperCase() : subnet.id,
        address: subnet.prefixes[0]?.includes(":")
          ? subnet.prefixes[0].replace(
              "::/64",
              "::" + String(Math.floor(next() * 999)),
            )
          : (subnet.prefixes[0]?.replace(
              ".0/24",
              "." + String(Math.floor(next() * 250)),
            ) ?? ""),
      };
    };
    const interfaces: NetworkObservation["networkInterfaces"] = [];
    for (let i = 0; i < nics; i++) {
      const id =
        network(next() < 0.05 ? 9 : e, "rg-nics") +
        (next() < 0.05 ? "virtualMachineScaleSets/vmss/" : "") +
        "networkInterfaces/nic-" +
        String(e) +
        "-" +
        String(i);
      const shape = next();
      const own = pick(subnets);
      interfaces.push({
        id: next() < 0.1 ? id.toUpperCase() : id,
        name: "nic-" + String(i),
        ...(next() < 0.5 && {
          vmId: id.replace("networkInterfaces", "virtualMachines"),
        }),
        ...(next() < 0.03 && { scaleSet: true as const }),
        ipForwarding: false,
        privateEndpointId: null,
        ipConfigurations:
          shape < 0.08
            ? []
            : shape < 0.25
              ? [ipConfiguration(), ipConfiguration()]
              : shape < 0.4
                ? // Several IP configurations in one subnet, out of order.
                  [own, own, own].map((s) => ({
                    subnetId: s.id,
                    address: s.prefixes[0]?.includes(":")
                      ? s.prefixes[0].replace(
                          "::/64",
                          "::" + String(Math.floor(next() * 999)),
                        )
                      : (s.prefixes[0]?.replace(
                          ".0/24",
                          "." + String(Math.floor(next() * 250)),
                        ) ?? ""),
                  }))
                : shape < 0.43
                  ? [
                      {
                        subnetId:
                          network(e, "rg-x") +
                          "virtualNetworks/gone/subnets/s0",
                        address: "10.9.0.4",
                      },
                    ]
                  : [ipConfiguration()],
      });
    }
    const endpoints: NetworkObservation["privateEndpoints"] = [];
    for (let p = 0; p < Math.ceil(nics / 20); p++) {
      const id = network(e, "rg-pe") + "privateEndpoints/pe-" + String(p);
      const nicIds = Array.from(
        { length: 1 + Math.floor(next() * 2) },
        (_, k) => {
          const nicId =
            network(e, "rg-pe") +
            "networkInterfaces/pe-" +
            String(p) +
            "." +
            String(k);
          if (next() < 0.9)
            interfaces.push({
              id: nicId,
              name: "pe-" + String(p),
              ipForwarding: false,
              privateEndpointId: k === 0 ? id : null,
              ipConfigurations: [ipConfiguration()],
            });
          return k === 1 ? nicId.toUpperCase() : nicId;
        },
      );
      endpoints.push({
        id,
        subnetId: pick(subnets).id,
        networkInterfaceIds: nicIds,
      });
    }
    const asgs: NetworkObservation["externalAsgs"] = Array.from(
      { length: 6 },
      (_, a) => ({
        id:
          network(a === 5 ? 9 : e, "rg-asg") +
          "applicationSecurityGroups/asg-" +
          String(a),
        members: interfaces
          .filter(() => next() < 0.1)
          .map((n) => ({
            id: next() < 0.3 ? n.id.toUpperCase() : n.id,
            addresses: n.ipConfigurations,
          })),
        ipv6OnlyMemberIds: [],
      }),
    );
    environments.push({
      id: "env-" + String(e),
      asg_pattern: "asg-{object}-{vnet}-{region}",
      resource_group_pattern:
        e === 0 ? "rg-{vnetResourceGroup}" : "rg-{subscriptionName}-{region}",
      subscriptions: [subscription(e)],
      snapshot: {
        workloadCatalogComplete: true,
        externalAsgs: asgs,
        ...(e === 0 && {
          dualStackAsgMembers: Object.fromEntries(
            asgs
              .slice(0, 2)
              .map((a) => [a.id, a.members.slice(0, 1).map((m) => m.id)]),
          ),
        }),
        ...(e === 1 && {
          naming: {
            subscriptions: { [subscription(1).toLowerCase()]: "prod" },
            resourceGroups: [],
            nsgIds: [],
          },
        }),
        vnets,
        subnets,
        networkInterfaces: interfaces,
        privateEndpoints: endpoints,
        privateEndpointSubnetIds: [],
      },
    });
  }
  return { environments, subnetIds, next, pick };
}

function zonesFor(
  subnetIds: readonly string[],
  count: number,
  next: () => number,
  pick: <T>(values: readonly T[]) => T,
): Zone[] {
  // Zones in random order, some on the same subnet, some in another case and
  // some on subnets the observation does not hold.
  return Array.from({ length: count }, (_, i) => {
    const subnet =
      next() < 0.1
        ? pick(subnetIds) + "/unobserved-" + String(i)
        : pick(subnetIds);
    return {
      id: "zone-" + String(i),
      name: "Zone " + String(i),
      environmentId: "env-0",
      subnetId: next() < 0.3 ? subnet.toUpperCase() : subnet,
      vnetId: subnet.split("/subnets/")[0] ?? "",
      managedNsgId: "nsg-" + String(i),
      prefixes: ["10.0.0.0/24"],
      settings: {
        egressPosture: "strict",
        extraPrefixes: [],
        inheritedDefaults: {
          inboundFromVirtualNetwork: true,
          outboundToVirtualNetwork: true,
          outboundToInternet: true,
        },
      },
    };
  });
}

it("builds the workload catalog the reference builds", () => {
  const catalogs: ReturnType<typeof catalogOf>[] = [];
  for (const [nics, zoneCount, seed] of [
    [40, 12, 1],
    [400, 300, 2],
    [1500, 2500, 3],
  ] as const) {
    const { environments, subnetIds, next, pick } = estate(nics, seed);
    const zones = zonesFor(subnetIds, zoneCount, next, pick);
    const actual = catalogOf(environments, zones);
    const expected = referenceCatalog(environments, zones);
    expect([...actual.candidates]).toStrictEqual([...expected.candidates]);
    expect([...actual.occupied]).toStrictEqual([...expected.occupied]);
    expect([...actual.asgs]).toStrictEqual([...expected.asgs]);
    catalogs.push(actual);
  }
  const candidates = catalogs.flatMap((c) => [...c.candidates.values()]);
  // The fixtures reach every branch the Zone index changes.
  expect(candidates.some((c) => c.zones.length === 0)).toBe(true);
  expect(candidates.some((c) => c.zones.length > 1)).toBe(true);
  expect(
    candidates.some(
      (c) => new Set(c.workload.addresses.map((a) => a.subnetId)).size > 1,
    ),
  ).toBe(true);
  expect(candidates.some((c) => c.workload.kind === "privateEndpoint")).toBe(
    true,
  );
  expect(
    candidates.some((c) =>
      c.workload.addresses.some((a) => a.address.includes(":")),
    ),
  ).toBe(true);
});

it("keeps Zone names in Zone order for an interface in two subnets", () => {
  const { environments, subnetIds } = estate(0, 4);
  const [first, second] = subnetIds;
  const vnetId = first?.split("/subnets/")[0] ?? "";
  const base = environments[0]?.snapshot;
  if (!base || !first || !second) throw Error("fixture");
  const nic = network(0, "rg-nics") + "networkInterfaces/two";
  const rows = [
    {
      ...(environments[0] as CatalogEnvironment),
      snapshot: {
        ...base,
        networkInterfaces: [
          {
            id: nic,
            name: "two",
            ipForwarding: false,
            privateEndpointId: null,
            ipConfigurations: [
              { subnetId: first, address: "10.0.0.4" },
              { subnetId: second.toUpperCase(), address: "10.0.1.4" },
            ],
          },
        ],
        privateEndpoints: [],
      },
    },
  ];
  const zone = (id: string, subnetId: string): Zone => ({
    id,
    name: id,
    environmentId: "env-0",
    subnetId,
    vnetId,
    managedNsgId: "nsg-" + id,
    prefixes: ["10.0.0.0/24"],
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
  const zones = [
    zone("c", second),
    zone("a", first.toUpperCase()),
    zone("b", second),
    zone("d", first),
  ];
  expect(
    catalogOf(rows, zones).candidates.get(nic.toLowerCase())?.zones,
  ).toEqual(["c", "a", "b", "d"]);
  expect(
    referenceCatalog(rows, zones).candidates.get(nic.toLowerCase())?.zones,
  ).toEqual(["c", "a", "b", "d"]);
});

it("reads workloads as the per-address Zone search did", () => {
  const { environments, subnetIds, next, pick } = estate(300, 5);
  const zones = zonesFor(subnetIds, 400, next, pick).map((z, i) => ({
    ...z,
    environmentId: i % 3 ? "env-0" : "env-1",
  }));
  const workloads = [...catalogOf(environments, zones).candidates.values()]
    .map((c) => c.workload)
    .concat(
      // An address in a subnet that no Zone holds falls back to the VNet.
      { ...workload(subnetIds), vnetId: zones[0]?.vnetId ?? "" },
      { ...workload(subnetIds), environmentId: "env-1" },
    );
  const accesses = [
    coverageFromGrants([]),
    coverageFromGrants([{ role: "viewer", scope: "instance" }]),
    coverageFromGrants([{ role: "viewer", scope: "environment:env-1" }]),
    coverageFromGrants([
      {
        role: "editor",
        scope: "vnet:" + (zones[0]?.vnetId ?? "").toLowerCase(),
      },
    ]),
    coverageFromGrants(
      zones
        .filter(() => next() < 0.7)
        .map((z) => ({ role: "viewer" as const, scope: "zone:" + z.id })),
    ),
  ];
  let readable = 0;
  for (const access of accesses) {
    const reader = workloadReader(zones, access);
    for (const w of workloads) {
      const expected = referenceReadableWorkload(w, zones, access);
      expect(reader(w)).toBe(expected);
      if (expected) readable++;
    }
  }
  expect(readable).toBeGreaterThan(0);
  expect(readable).toBeLessThan(accesses.length * workloads.length);
});

function workload(subnetIds: readonly string[]) {
  return {
    id: "nic-outside",
    kind: "nic" as const,
    name: "outside",
    environmentId: "env-0",
    vnetId: "",
    addresses: [
      { subnetId: (subnetIds[0] ?? "") + "/nowhere", address: "10.0.0.9" },
    ] as [{ subnetId: string; address: string }],
  };
}
