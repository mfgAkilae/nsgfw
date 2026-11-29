import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { URL } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { replaceSession } from "@nsgfw/db";
import {
  createTranslationSnapshot,
  versionWriteState,
  engineVersion,
} from "@nsgfw/engine";
import { ruleBaseSchema } from "@nsgfw/model";

const { ruleBaseValues, translationValues } = await import(
  new URL("./version-values.js", import.meta.resolve("@nsgfw/db"))
);
export const tenantId = "fc75f57b-7db8-42cb-8a6e-000000000001",
  environmentId = "fc75f57b-7db8-42cb-8a6e-000000000002";
export function address(i) {
  return `192.0.${i >>> 8}.${i & 255}`;
}
export function rule(id, source, destination) {
  return {
    id,
    name: id,
    source,
    destination,
    service: ["builtin:any-service"],
    enabled: true,
    action: "allow",
    owner: { kind: "group", id: "editors" },
    comment: "",
    ticketReference: "",
  };
}
export async function session(db, id, authTime) {
  const token = randomBytes(32).toString("base64url");
  const publisher = id === "publisher";
  const principal = publisher ? id : randomUUID();
  if (!publisher)
    await db
      .insertInto("scope_assignment")
      .values({
        tenant_id: tenantId,
        scope: "instance",
        kind: "user",
        principal_id: principal,
        role: "editor",
        assigned_by: "publisher",
      })
      .execute();
  await replaceSession(
    db,
    undefined,
    {
      tenant_id: tenantId,
      object_id: principal,
      display_name: id,
      instance_admin: publisher,
      ...(authTime && { auth_time: authTime }),
      session_hash: createHash("sha256").update(token).digest("base64url"),
    },
    [],
  );
  return { principal, cookie: "__Host-nsgfw-session=" + token };
}
async function insert(db, table, rows) {
  for (let i = 0; i < rows.length; i += 500)
    await db
      .insertInto(table)
      .values(rows.slice(i, i + 500))
      .execute();
}
export async function seed(
  db,
  count,
  resourceIds = { vnet: "lab", subnet: (i) => "s" + i, nsg: (i) => "n" + i },
) {
  const zones = Array.from({ length: count }, (_, i) => ({
    id: "z" + i,
    name: "Zone " + i,
    environmentId,
    vnetId: resourceIds.vnet,
    subnetId: resourceIds.subnet(i),
    managedNsgId: resourceIds.nsg(i),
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
  const addresses = Array.from({ length: count / 2 }, (_, i) => ({
    id: "a" + i,
    name: "Address " + i,
    kind: "ip",
    address: address(i),
  }));
  const rules = addresses.map((a, i) =>
    rule("r" + i, ["z" + 2 * i, "z" + (2 * i + 1)], [a.id]),
  );
  const base = ruleBaseSchema.parse({
    zones,
    addresses,
    rules,
    services: [],
    serviceGroups: [],
  });
  const inventory = {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
    privateEndpointSubnetIds: [],
  };
  const start = performance.now();
  console.log(
    JSON.stringify({
      phase: "starting baseline translation",
      zones: zones.length,
      rules: rules.length,
      objects: addresses.length,
    }),
  );
  const snapshot = createTranslationSnapshot(base, inventory);
  console.log(
    JSON.stringify({
      phase: "seed translation",
      zones: count,
      ms: performance.now() - start,
      peakKiB: process.resourceUsage().maxRSS,
    }),
  );
  for (const nsg of snapshot.nsgs) {
    const i = Math.floor(Number(nsg.zoneId.slice(1)) / 2);
    assert(
      nsg.outbound.some(
        (r) =>
          r.origin.ruleId === "r" + i &&
          r.destination.some((d) => d.replace(/\/32$/, "") === address(i)),
      ),
      "Missing effective Object in " + nsg.zoneId,
    );
  }
  assert.equal(snapshot.nsgs.length, count);
  const deployed = versionWriteState(snapshot);
  await session(db, "publisher");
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
        checked_at: new Date(),
        next_check_at: new Date(),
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
        description: "Load estate",
        ticket: "",
        engine_version: engineVersion,
      })
      .execute();
    for (const [table, values] of [
      ["rule_base_value", ruleBaseValues(base)],
      ["version_fact", translationValues(snapshot)],
    ]) {
      console.log(
        JSON.stringify({
          phase: "seeding version",
          table,
          rows: values.length,
        }),
      );
      await insert(
        trx,
        table,
        values.map(({ kind, id, value }) => ({
          kind,
          id,
          value: JSON.stringify(value),
          first_version: 1,
        })),
      );
    }
    for (const [kind, items, key] of [
      ["nsg", deployed.nsgs, "managedNsgId"],
      ["subnet", deployed.subnets, "subnetId"],
    ]) {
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
    }
  });
}

export function requireLimits() {
  assert.equal(process.env.BENCH_ISOLATED, "1", "Use the isolated runner");
  for (const file of ["memory.max", "cpu.max", "pids.max"])
    assert(
      !readFileSync("/sys/fs/cgroup/" + file, "utf8").includes("max"),
      "Missing cgroup limit: " + file,
    );
}
