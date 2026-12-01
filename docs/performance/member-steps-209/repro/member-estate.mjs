// Issue 209: the #128 Full Estate plus one ARM VNet whose app tier moves
// between two Managed ASGs. Imports the pinned #128 estate helpers.
import assert from "node:assert/strict";
import { URL } from "node:url";
import { performance } from "node:perf_hooks";
import {
  createTranslationSnapshot,
  versionWriteState,
  engineVersion,
} from "@nsgfw/engine";
import { ruleBaseSchema } from "@nsgfw/model";
import { address, environmentId, rule, session, tenantId } from "./estate.mjs";

const { ruleBaseValues, translationValues } = await import(
  new URL("./version-values.js", import.meta.resolve("@nsgfw/db"))
);
const { pollFacts } = await import(
  new URL("./inventory-delta.js", import.meta.resolve("@nsgfw/db"))
);

export const subscription = "fc75f57b-7db8-42cb-8a6e-0000000000aa";
const group = "/subscriptions/" + subscription + "/resourcegroups/bench";
const network = group + "/providers/microsoft.network/";
export const vnetId = network + "virtualnetworks/members";
const region = "westeurope";
const subnetOf = (name) => vnetId + "/subnets/" + name;
export const nicId = (i) =>
  network + "networkinterfaces/app-" + String(i).padStart(5, "0");
export const asgId = (name) => network + "applicationsecuritygroups/asg-" + name;
/** 10.200.0.4 onwards; the app subnet holds 4,091 interfaces. */
export const nicIp = (i) => `10.200.${(i + 4) >>> 8}.${(i + 4) & 255}`;

function memberZone(id, prefix, posture) {
  return {
    id,
    name: "Members " + id,
    environmentId,
    vnetId,
    subnetId: subnetOf(id),
    managedNsgId: network + "networksecuritygroups/nsg-" + id,
    prefixes: [prefix],
    settings: {
      egressPosture: posture,
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  };
}
export function workload(i, asg) {
  return {
    kind: "nic",
    id: nicId(i),
    name: "app-" + String(i).padStart(5, "0"),
    vnetId,
    environmentId,
    managedAsgId: asgId(asg),
    addresses: [{ subnetId: subnetOf("app"), address: nicIp(i) }],
  };
}
/** Interfaces `nics` and `nics + 1` stay in green and blue, so both ASGs
 * and their NSG rules exist before and after the move. */
export function memberObjects(nics, moved) {
  const tier = Array.from({ length: nics }, (_, i) => i);
  return {
    blue: {
      kind: "managedAsg",
      id: "blue",
      name: "blue",
      workloads: [
        ...(moved ? [] : tier.map((i) => workload(i, "blue"))),
        workload(nics + 1, "blue"),
      ],
    },
    green: {
      kind: "managedAsg",
      id: "green",
      name: "green",
      workloads: [
        ...(moved ? tier.map((i) => workload(i, "green")) : []),
        workload(nics, "green"),
      ],
    },
  };
}
function observation(nics) {
  const subnet = (name, prefix) => ({
    id: subnetOf(name),
    vnetId,
    name,
    prefixes: [prefix],
    nsgId: network + "networksecuritygroups/nsg-" + name,
    region,
    privateEndpointNetworkPolicies: "Enabled",
    privateEndpointIps: [],
    reasons: [],
  });
  return {
    workloadCatalogComplete: true,
    externalAsgs: [],
    dualStackAsgMembers: {},
    vnets: [
      {
        id: vnetId,
        name: "members",
        region,
        addressSpaces: ["10.200.0.0/15"],
        peerings: [],
      },
    ],
    subnets: [subnet("app", "10.200.0.0/20"), subnet("db", "10.201.0.0/24")],
    networkInterfaces: Array.from({ length: nics + 2 }, (_, i) => ({
      id: nicId(i),
      name: "app-" + String(i).padStart(5, "0"),
      vmId: null,
      ipForwarding: false,
      privateEndpointId: null,
      ipConfigurations: [{ subnetId: subnetOf("app"), address: nicIp(i) }],
    })),
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
}

async function insert(db, table, rows) {
  for (let i = 0; i < rows.length; i += 500)
    await db
      .insertInto(table)
      .values(rows.slice(i, i + 500))
      .execute();
}

/** `count` Zones as in #128 and `nics` interfaces in asg-blue. Rules let blue
 * reach db on 5432 and green on 1433, so the leaves of blue form the first
 * member step and the joins of green the last. A strict app Zone carries
 * both rules on its own NSG, so each leave bounds each join. */
export async function seed(db, count, nics, posture = "strict") {
  assert(nics + 2 <= 4091);
  const zones = Array.from({ length: count }, (_, i) => ({
    id: "z" + i,
    name: "Zone " + i,
    environmentId,
    vnetId: "lab",
    subnetId: "s" + i,
    managedNsgId: "n" + i,
    prefixes: [`10.${i >>> 8}.${i & 255}.0/24`],
    settings: {
      egressPosture: "strict",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  }));
  const app = memberZone("app", "10.200.0.0/20", posture),
    data = memberZone("db", "10.201.0.0/24", "destination-enforced");
  const addresses = Array.from({ length: count / 2 }, (_, i) => ({
    id: "a" + i,
    name: "Address " + i,
    kind: "ip",
    address: address(i),
  }));
  const rules = addresses.map((a, i) =>
    rule("r" + i, ["z" + 2 * i, "z" + (2 * i + 1)], [a.id]),
  );
  const { blue, green } = memberObjects(nics, false);
  const base = ruleBaseSchema.parse({
    zones: [...zones, app, data],
    addresses: [...addresses, blue, green],
    rules: [
      ...rules,
      { ...rule("r-blue", ["blue"], ["db"]), service: ["pg"] },
      { ...rule("r-green", ["green"], ["db"]), service: ["sql"] },
    ],
    services: [
      { kind: "service", id: "pg", name: "pg", protocol: "tcp", ports: { from: 5432, to: 5432 } },
      { kind: "service", id: "sql", name: "sql", protocol: "tcp", ports: { from: 1433, to: 1433 } },
    ],
    serviceGroups: [],
  });
  const snapshotNetwork = observation(nics);
  const inventory = {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
    privateEndpointSubnetIds: [],
    vnets: [
      { id: "lab", addressSpaces: ["10.0.0.0/9"], peerings: [] },
      ...snapshotNetwork.vnets.map((v) => ({
        id: v.id,
        addressSpaces: v.addressSpaces,
        peerings: [],
      })),
    ],
    subnets: [
      ...zones.map((z) => ({
        id: z.subnetId,
        vnetId: z.vnetId,
        prefixes: z.prefixes,
        region,
      })),
      ...snapshotNetwork.subnets.map((s) => ({
        id: s.id,
        vnetId: s.vnetId,
        prefixes: s.prefixes,
        region: s.region,
        privateEndpointIps: [],
        privateEndpointNetworkPolicies: "Enabled",
      })),
    ],
  };
  const start = performance.now();
  const snapshot = createTranslationSnapshot(base, inventory);
  console.log(
    JSON.stringify({
      phase: "seed translation",
      zones: count + 2,
      nics,
      posture,
      ms: performance.now() - start,
    }),
  );
  assert.equal(snapshot.nsgs.length, count + 2);
  const deployed = versionWriteState(snapshot);
  await session(db, "publisher");
  const now = new Date();
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto("environment")
      .values({
        id: environmentId,
        name: "Lab",
        tenant_id: tenantId,
        scope: JSON.stringify({ kind: "subscriptions", subscriptionIds: [] }),
        deployment_mode: "ARM",
        nsg_pattern: "nsg-{subnet}",
        resource_group_pattern: "{vnetResourceGroup}",
        inventory: "verified",
        checked_at: now,
        next_check_at: now,
      })
      .execute();
    const set = await trx
      .insertInto("change_set")
      .values({
        tenant_id: tenantId,
        owner_id: "publisher",
        base_version: 0,
        revision: 1,
        discarded: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await trx.insertInto("rule_base_version").values({ number: 1 }).execute();
    await trx
      .insertInto("version_commit")
      .values({
        number: 1,
        set_id: set.id,
        revision: 1,
        edit_token: "seed",
        tool_path_review: JSON.stringify({ reviewKey: "0".repeat(64) }),
        actor_name: "publisher",
        actor_id: "publisher",
        description: "Load estate with member tier",
        ticket: "",
        engine_version: engineVersion,
      })
      .execute();
    for (const [table, values] of [
      ["rule_base_value", ruleBaseValues(base)],
      ["version_fact", translationValues(snapshot)],
    ])
      await insert(
        trx,
        table,
        values.map(({ kind, id, value }) =>
          // Stored as publishVersion stores a Managed ASG object.
          kind === "address" && value.kind === "managedAsg"
            ? {
                kind: "managedAddress",
                id,
                value: JSON.stringify({ id }),
                managed_asg: JSON.stringify(value),
                first_version: 1,
              }
            : { kind, id, value: JSON.stringify(value), first_version: 1 },
        ),
      );
    for (const [kind, items, key] of [
      ["nsg", deployed.nsgs, "managedNsgId"],
      ["subnet", deployed.subnets, "subnetId"],
    ])
      await insert(
        trx,
        "deployed_state",
        items.map((value) => ({
          kind,
          resource_id: value[key],
          environment_id: environmentId,
          value: JSON.stringify(value),
        })),
      );
    // Deployed membership: the tier and its anchor in asg-blue, the other
    // anchor in asg-green.
    const asg = (name) => ({
      id: asgId(name),
      environmentId,
      vnetId,
      location: region,
    });
    const member = (i, name) => ({
      nicId: nicId(i),
      environmentId,
      vnetId,
      ips: [nicIp(i)],
      asgs: [asgId(name)],
      region,
    });
    await insert(trx, "deployed_member", [
      ...["blue", "green"].map((name) => ({
        environment_id: environmentId,
        kind: "asg",
        resource_id: asgId(name),
        value: JSON.stringify(asg(name)),
        arm_state: JSON.stringify({ kind: "asg", location: region, tags: {} }),
        confirmed_at: now,
      })),
      ...Array.from({ length: nics + 2 }, (_, i) => {
        const value = member(i, i === nics ? "green" : "blue");
        return {
          environment_id: environmentId,
          kind: "nic",
          resource_id: value.nicId,
          value: JSON.stringify(value),
          arm_state: JSON.stringify({
            kind: "nic",
            asgs: value.asgs,
            managed: value.asgs,
          }),
          confirmed_at: now,
        };
      }),
    ]);
    // Writer evidence and the observed workload catalog for the object edit.
    const scope = "/subscriptions/" + subscription;
    await trx
      .insertInto("environment_member")
      .values({ environment_id: environmentId, resource: scope })
      .execute();
    await trx
      .insertInto("permission_check")
      .values({
        environment_id: environmentId,
        scope,
        role: "Writer",
        missing: [],
        unverified: [],
        asg_writer: JSON.stringify({ missing: [], unverified: [] }),
      })
      .execute();
    const { revision } = await trx
      .selectFrom("environment")
      .select("revision")
      .where("id", "=", environmentId)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("network_observation")
      .values({
        environment_id: environmentId,
        attempted_at: now,
        next_read_at: new Date(now.getTime() + 86_400_000),
        complete: true,
        observed_at: now,
        snapshot: JSON.stringify(snapshotNetwork),
      })
      .execute();
    await trx
      .insertInto("inventory_poll")
      .values({
        environment_id: environmentId,
        revision,
        facts: JSON.stringify(pollFacts(snapshotNetwork, [subscription])),
        available: true,
      })
      .execute();
  });
}
