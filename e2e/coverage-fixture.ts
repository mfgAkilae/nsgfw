import { withFixturePublicationLock } from "./fixture-publication.ts";
import type { openDatabase } from "../packages/db/dist/index.js";
import type { Rule, Zone } from "../packages/model/dist/index.js";
import { ruleBaseSchema } from "../packages/model/dist/index.js";
import {
  createTranslationSnapshot,
  versionWriteState,
} from "../packages/engine/dist/index.js";

export const coverageGroup = "cc000000-0000-4000-8000-000000000001";
export const coverageSubscription = "aaa00000-0000-4000-8000-000000000002";
export const homeVnet =
  "/subscriptions/" +
  coverageSubscription +
  "/resourcegroups/test/providers/microsoft.network/virtualnetworks/home";

export async function seedCoverage(
  db: ReturnType<typeof openDatabase>,
  home: Zone,
  flowHelpers = false,
) {
  const remote = {
    ...home,
    id: "remote",
    name: "Production",
    vnetId: homeVnet + "-prod",
    subnetId: "subnet-private",
    managedNsgId: "nsg-private",
    prefixes: ["10.29.0.0/24"],
  };
  await db
    .insertInto("environment_member")
    .values({
      environment_id: home.environmentId,
      resource: "/subscriptions/" + coverageSubscription,
    })
    .onConflict((c) => c.doNothing())
    .execute();
  await withFixturePublicationLock(db, (transaction) =>
    transaction
      .insertInto("rule_base_value")
      .values({
        id: remote.id,
        kind: "zone",
        first_version: 0,
        end_version: null,
        value: JSON.stringify(remote),
      })
      .execute(),
  );
  const tag = {
    id: "vnet-tag",
    name: "VirtualNetwork",
    kind: "serviceTag",
    tag: "VirtualNetwork",
  };
  const https = {
    id: "https",
    name: "HTTPS",
    kind: "service",
    protocol: "tcp",
    ports: { from: 443, to: 443 },
  };
  const dns = {
    ...https,
    id: "dns",
    name: "DNS",
    protocol: "udp",
    ports: { from: 53, to: 53 },
  };
  const extra = {
    ...https,
    id: "flow-helper-tcp",
    name: "TCP 9443",
    ports: { from: 9443, to: 9443 },
  };
  const services = flowHelpers ? [https, dns, extra] : [https, dns];
  for (const [kind, values] of [
    ["address", [tag]],
    ["service", services],
  ] as const) {
    await withFixturePublicationLock(db, (transaction) =>
      transaction
        .insertInto("rule_base_value")
        .values(
          values.map((o) => ({
            kind,
            id: o.id,
            first_version: 0,
            end_version: null,
            value: JSON.stringify(o),
          })),
        )
        .execute(),
    );
  }
  const rules: Rule[] = (
    [
      ["local-a", "Sandbox DNS", home.id, "dns"],
      ["prod-https", "Production HTTPS", remote.id, "https"],
      ["prod-dns", "Production DNS", remote.id, "dns"],
      ["local-b", "Sandbox HTTPS", home.id, "https"],
    ] as const
  ).map(([id, name, destination, service]) => ({
    id,
    name,
    destination: [destination],
    source: [tag.id],
    service: [service],
    owner: { kind: "group", id: "net" },
    ticketReference: "",
    comment: "",
    enabled: true,
    action: "deny",
  }));
  if (flowHelpers)
    rules.push({
      id: "flow-helper-allow",
      name: "Original VNet allow",
      action: "allow",
      enabled: true,
      source: [home.id],
      destination: [tag.id],
      service: [extra.id],
      owner: { kind: "group", id: "net" },
      ticketReference: "",
      comment: "",
    });
  for (const [i, r] of rules.entries()) {
    await withFixturePublicationLock(db, (transaction) =>
      transaction
        .insertInto("rule_base_value")
        .values([
          {
            id: r.id,
            kind: "rule",
            first_version: 0,
            end_version: null,
            value: JSON.stringify(r),
          },
          {
            id: r.id,
            kind: "placement",
            first_version: 0,
            end_version: null,
            value: JSON.stringify({ position: i }),
          },
        ])
        .execute(),
    );
  }
  const vnets = [home, remote].map((z) => ({
    id: z.vnetId,
    name: z.name,
    region: "eastus",
    addressSpaces: flowHelpers && z === home ? ["10.0.0.0/16"] : z.prefixes,
    peerings: [],
  }));
  const subnets = [home, remote].map((z) => ({
    id: z.subnetId,
    name: z.name,
    vnetId: z.vnetId,
    prefixes: z.prefixes,
    region: "eastus",
    nsgId: z.managedNsgId,
    privateEndpointNetworkPolicies: "Enabled",
    privateEndpointIps: [],
    reasons: [],
  }));
  const snapshot = {
    vnets,
    subnets,
    privateEndpointSubnetIds: [],
    privateEndpoints: [],
    networkInterfaces: [],
  };
  await db
    .insertInto("network_observation")
    .values({
      environment_id: home.environmentId,
      complete: true,
      snapshot: JSON.stringify(snapshot),
      observed_at: new Date(),
      attempted_at: new Date(),
      next_read_at: new Date(),
    })
    .execute();
  const base = ruleBaseSchema.parse({
    zones: [home, remote],
    addresses: [tag],
    services,
    serviceGroups: [],
    rules,
  });
  const translation = createTranslationSnapshot(base, {
    outsideZonePrefixes: [],
    applicationGatewayV2SubnetIds: [],
    privateEndpointSubnetIds: [],
    vnets,
    subnets: subnets.map(({ id, vnetId, prefixes }) => ({
      id,
      vnetId,
      prefixes,
    })),
  });
  const stored = {
    inventory: JSON.stringify(translation.inventory),
    nsgs: JSON.stringify(translation.nsgs),
    usage: JSON.stringify(translation.usage),
    placements: JSON.stringify(translation.placements),
  };
  await db
    .insertInto("legacy_version_translation")
    .values({ version: 0, ...stored })
    .onConflict((c) => c.column("version").doUpdateSet(stored))
    .execute();
  const deployed = versionWriteState(translation);
  for (const value of [...deployed.nsgs, ...deployed.subnets]) {
    const entry =
      "subnetId" in value
        ? { kind: "subnet" as const, resource_id: value.subnetId }
        : { kind: "nsg" as const, resource_id: value.managedNsgId };
    await db
      .insertInto("deployed_state")
      .values({
        ...entry,
        environment_id: home.environmentId,
        value: JSON.stringify(value),
      })
      .onConflict((c) =>
        c
          .columns(["environment_id", "kind", "resource_id"])
          .doUpdateSet({ value: JSON.stringify(value) }),
      )
      .execute();
  }
  return remote;
}
