// Run after pnpm build. Sizes are Zone counts; half as many local Rules are enabled or disabled.
import { performance } from "node:perf_hooks";
import {
  createTranslationSnapshot,
  translateIncremental,
} from "../dist/index.js";

function fixture(size, enabled) {
  const zones = Array.from({ length: size }, (_, i) => ({
    id: `z${i}`,
    name: `z${i}`,
    subnetId: `subnet${i}`,
    managedNsgId: `nsg${i}`,
    vnetId: "vnet",
    environmentId: "env",
    prefixes: [`10.${i >>> 8}.${i & 255}.0/24`],
    settings: {
      egressPosture: "destination-enforced",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  }));
  const rules = Array.from({ length: Math.floor(size / 2) }, (_, i) => ({
    id: `r${i}`,
    name: `r${i}`,
    action: "deny",
    source: [zones[i * 2].id],
    destination: [zones[i * 2 + 1].id],
    service: ["builtin:any-service"],
    enabled,
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "editors" },
  }));
  const base = {
    zones,
    rules,
    addresses: [],
    services: [],
    serviceGroups: [],
    internalAddressSpace: ["10.0.0.0/8"],
  };
  const inventory = {
    outsideZonePrefixes: [],
    applicationGatewayV2SubnetIds: [],
    subnets: zones.map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: z.prefixes,
      privateEndpointIps: [],
      region: "eastus",
      privateEndpointNetworkPolicies: "Disabled",
    })),
  };
  return { base, inventory };
}

function measure(label, fn) {
  const start = performance.now();
  const result = fn();
  const ms = Math.round(performance.now() - start);
  console.log(label, ms, result.translatedNsgIds?.length ?? "");
  return result;
}

for (const size of process.argv.slice(2).length
  ? process.argv.slice(2).map(Number)
  : [1000, 20000]) {
  for (const enabled of [false, true]) {
    const label = `${size} Zones / ${size / 2} ${enabled ? "enabled" : "disabled"} Rules`;
    const { base, inventory } = fixture(size, enabled);
    const previous = measure(label + " full snapshot", () =>
      createTranslationSnapshot(base, inventory),
    );
    measure(label + " disjoint outside /32", () =>
      translateIncremental(previous, base, {
        ...inventory,
        outsideZonePrefixes: ["198.51.100.7/32"],
      }),
    );
    measure(label + " overlapping unmanaged subnet", () =>
      translateIncremental(previous, base, {
        ...inventory,
        subnets: [
          ...inventory.subnets,
          { id: "unmanaged", vnetId: "other", prefixes: ["10.0.1.0/28"] },
        ],
      }),
    );
    measure(label + " overlapping endpoint", () =>
      translateIncremental(previous, base, {
        ...inventory,
        subnets: inventory.subnets.map((s, i) =>
          i === 1 ? { ...s, privateEndpointIps: ["10.0.1.16"] } : s,
        ),
      }),
    );
    measure(label + " local rename", () =>
      translateIncremental(
        previous,
        {
          ...base,
          rules: base.rules.map((r, i) =>
            i === 0 ? { ...r, name: "renamed" } : r,
          ),
        },
        inventory,
      ),
    );
  }
}
