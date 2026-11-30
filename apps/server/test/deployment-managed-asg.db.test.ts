import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { runArmDeployment, sharedReadBudget } from "@nsgfw/db";
import { azureEnvironmentAccess, azureRead, deploymentArm } from "@nsgfw/azure";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import {
  createTranslationSnapshot,
  armSecurityRules,
  versionWriteState,
  type NsgRule,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import type { AddressObject, Zone } from "@nsgfw/model";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import {
  prepareDeployment,
  publicationLock,
} from "../../../packages/db/src/deployment-plan.js";
import { withDeploymentLease } from "../../../packages/db/src/deployment-lease.js";
import {
  dispatchOverwrites,
  requestOverwrite,
} from "../../../packages/db/src/drift-overwrite.js";
import {
  address,
  base,
  db,
  envId,
  inventory,
  options,
  subscriptionId,
  tenantId,
  zone,
} from "./publication-fixture.js";

const reason = "Managed ASG member steps required.";
const actor = { id: randomUUID(), name: "Deployment fixture" };

function peer(
  name: string,
  env: string,
  subscription: string,
  prefix: string,
): Zone {
  const vnet = zone.vnetId
    .replace(subscriptionId, subscription)
    .replace("estate", name);
  return {
    ...zone,
    id: name,
    name,
    environmentId: env,
    prefixes: [prefix],
    vnetId: vnet,
    subnetId: vnet + "/subnets/" + name,
    managedNsgId:
      zone.managedNsgId.replace(subscriptionId, subscription) + "-" + name,
  };
}

async function environment(id: string, sub: string) {
  await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
    values(${id},${tenantId},${id},${JSON.stringify({ kind: "subscriptions", subscriptionIds: [sub] })}::jsonb,'ARM','test','test','verified',now(),now())`.execute(
    db,
  );
  await sql`insert into environment_member(environment_id,resource) values(${id},${"/subscriptions/" + sub})`.execute(
    db,
  );
}

async function publish(version: number, snapshot: TranslationSnapshot) {
  const setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},${version - 1},1)`.execute(
      trx,
    );
    await publishVersion(
      trx,
      version,
      actor,
      { setId, revision: 1, token: "test", description: "Deployment plan" },
      ruleBaseValues(snapshot.base),
      translationValues(snapshot),
      "0".repeat(64),
      snapshot,
      () => {},
    );
  });
}

function allow(
  source: string,
  partition: ["prefix", 4] | ["asg", number] | ["fallback", string, 4],
): NsgRule {
  return {
    name: "allow-client",
    description: "test",
    priority: 101,
    source: [source],
    destination: ["*"],
    sourcePartition: partition,
    destinationPartition: ["any"],
    origin: { kind: "rule", ruleId: "allow-client" },
    access: "allow",
    protocol: "Tcp",
    sourcePorts: "*",
    destinationPorts: { from: 443, to: 443 },
  };
}

async function estate() {
  const b = randomUUID(),
    c = randomUUID(),
    subB = randomUUID(),
    subC = randomUUID();
  await environment(b, subB);
  await environment(c, subC);
  const prefix = peer("prefix", b, subB, "10.2.0.0/24"),
    peOnly = peer("pe", b, subB, "10.3.0.0/24"),
    independent = peer("independent", c, subC, "10.4.0.0/24");
  const zones = [zone, prefix, peOnly, independent];
  const asg = zone.managedNsgId.replace(
    "/networksecuritygroups/",
    "/applicationsecuritygroups/",
  );
  const ip = "10.0.0.10",
    pe = "192.0.2.77";
  const group: AddressObject = {
    kind: "managedAsg",
    id: "clients",
    name: "Clients",
    workloads: [
      {
        kind: "nic",
        id: "test-nic",
        name: "NIC",
        vnetId: zone.vnetId,
        environmentId: envId,
        managedAsgId: asg,
        addresses: [
          { subnetId: zone.subnetId, address: ip },
          { subnetId: zone.subnetId, address: "2001:db8::1" },
        ],
      },
      {
        kind: "privateEndpoint",
        id: "test-pe",
        name: "PE",
        vnetId: peOnly.vnetId,
        environmentId: b,
        addresses: [{ subnetId: peOnly.subnetId, address: pe }],
      },
    ],
  };
  const first = createTranslationSnapshot(
    { ...base, zones },
    {
      ...inventory,
      subnets: zones.map((z) => ({
        id: z.subnetId,
        vnetId: z.vnetId,
        prefixes: z.prefixes,
        region: "eastus",
      })),
      vnets: zones.map((z) => ({
        id: z.vnetId,
        addressSpaces: z.prefixes,
        peerings: [],
      })),
    },
  );
  const deployed = versionWriteState(first);
  for (const z of zones) {
    for (const [kind, id, value] of [
      ["subnet", z.subnetId, deployed.subnets.find((s) => s.zoneId === z.id)],
      ["nsg", z.managedNsgId, deployed.nsgs.find((n) => n.zoneId === z.id)],
    ] as const)
      await sql`insert into deployed_state(environment_id,kind,resource_id,value) values(${z.environmentId},${kind},${id},${JSON.stringify(value)}::jsonb)
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value`.execute(
        db,
      );
  }
  const rules = new Map([
    [zone.id, allow(asg, ["asg", 1])],
    [prefix.id, allow("10.0.0.0/24", ["prefix", 4])],
    [peOnly.id, allow(pe, ["fallback", "clients", 4])],
    [independent.id, allow("198.51.100.12", ["prefix", 4])],
  ]);
  const next: TranslationSnapshot = {
    ...first,
    base: { ...first.base, addresses: [group] },
    nsgs: first.nsgs.map((n) => {
      const rule = rules.get(n.zoneId);
      if (!rule) throw Error("Missing fixture Rule");
      return { ...n, inbound: [rule, ...n.inbound] };
    }),
  };
  return { b, c, prefix, peOnly, independent, first, next };
}

function runner(connection = db, run = runArmDeployment) {
  const sent: string[] = [];
  return {
    sent,
    deploy: (env: string) =>
      run(
        connection,
        tenantId,
        env,
        async (write, start) => {
          const permit = await start("eastus");
          expect(permit).toBe("ready");
          sent.push(write.resource_id);
          return { status: "confirmed" };
        },
        () => Promise.resolve({ status: "confirmed" }),
        () => Promise.resolve(null),
      ),
  };
}

async function job(env: string) {
  return (
    await sql<{
      status: string;
      version: number;
      error: string | null;
    }>`select status,version,error from arm_deployment where environment_id=${env}
    order by version desc limit 1`.execute(db)
  ).rows[0];
}

it("holds local and cross-VNet decision changes through Leave, supersession and retry while PE-only and independent writes finish", async () => {
  const { b, c, prefix, peOnly, independent, next } = await estate();
  await publish(1, next);
  const modern = runner();
  for (const env of [envId, b, c]) await modern.deploy(env);
  expect(modern.sent.sort()).toEqual(
    [peOnly.managedNsgId, independent.managedNsgId].sort(),
  );
  expect(await job(c)).toMatchObject({ status: "deployed" });
  expect(await job(b)).toMatchObject({ status: "failed", error: reason });
  expect(await job(envId)).toMatchObject({ status: "failed", error: reason });
  const leave: TranslationSnapshot = {
    ...next,
    base: { ...next.base, addresses: [] },
    nsgs: next.nsgs.map((n) => {
      const remaining = n.inbound.filter((r) => r.name !== "allow-client");
      if (n.zoneId === zone.id) return { ...n, inbound: remaining };
      if (n.zoneId === peOnly.id)
        return {
          ...n,
          inbound: [allow("10.0.0.10", ["prefix", 4]), ...remaining],
        };
      return n;
    }),
  };
  await publish(2, leave);
  await withDeploymentLease(db, tenantId, b, (conn, guard) =>
    prepareDeployment(conn, tenantId, b, guard, new Date().toISOString()),
  );
  expect(await job(b)).toMatchObject({ version: 2, status: "running" });
  await publish(3, leave);
  await modern.deploy(b);
  await modern.deploy(envId);
  const current = await job(b);
  expect(current).toMatchObject({
    version: 2,
    status: "failed",
    error: reason,
  });
  expect(
    (
      await sql`select plan_version from arm_deployment where environment_id=${b} and version=2`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ plan_version: 3 }]);
  expect(
    (
      await sql`select version,status,error from arm_resource_write where environment_id=${b} and version=2
    and resource_id=${peOnly.managedNsgId}`.execute(db)
    ).rows,
  ).toEqual([{ version: 2, status: "failed", error: reason }]);
  await sql`insert into arm_deployment_retry values(${b},2,${["nsg:" + prefix.managedNsgId]}::text[])`.execute(
    db,
  );
  await modern.deploy(b);
  expect(await job(b)).toMatchObject({ status: "failed", error: reason });
  expect(modern.sent).toHaveLength(2);
  expect(
    (
      await sql`select value->'members' as members from version_fact where kind='managedAsgHold' and id=${envId} and end_version is null`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    {
      members: [
        expect.objectContaining({ desired: false, ips: ["10.0.0.10"] }),
      ],
    },
  ]);
}, 30000);

it("holds an explicit ASG reference for an IPv6-only NIC without creating an IPv4 packet boundary", async () => {
  const { b, c, next, prefix, peOnly, independent } = await estate();
  const addresses = structuredClone(next.base.addresses);
  const group = addresses[0];
  if (group?.kind !== "managedAsg") throw Error("Missing managed group");
  for (const w of group.workloads)
    if (w.kind === "nic") {
      const v6 = w.addresses.find((a) => a.address.includes(":"));
      if (!v6) throw Error("Missing IPv6 address");
      w.addresses = [v6];
    }
  await publish(1, { ...next, base: { ...next.base, addresses } });
  const modern = runner();
  for (const env of [envId, b, c]) await modern.deploy(env);
  expect(modern.sent.sort()).toEqual(
    [prefix.managedNsgId, peOnly.managedNsgId, independent.managedNsgId].sort(),
  );
  expect(await job(envId)).toMatchObject({ status: "failed", error: reason });
}, 30000);

async function drift(env: string, resource: string) {
  const baseline = {
    kind: "nsg",
    location: "eastus",
    tags: {},
    rules: [],
    flushConnection: false,
  };
  await sql`update deployed_state set arm_state=${JSON.stringify(baseline)}::jsonb where resource_id=${resource}`.execute(
    db,
  );
  await sql`insert into drift_check(environment_id,attempted_at,unavailable) values(${env},now(),false) on conflict do nothing`.execute(
    db,
  );
  await sql`update environment set automatic_overwrite=true where id=${env}`.execute(
    db,
  );
  const stamp = new Date().toISOString(),
    diff = [{ field: "tags/owner", azure: "null", deployed: "test" }];
  await sql`insert into resource_drift(environment_id,resource_id,kind,baseline,differences,source,detected_at,checked_at)
    values(${env},${resource},'nsg',${JSON.stringify(baseline)}::jsonb,${JSON.stringify(diff)}::jsonb,'poll',now(),${stamp})`.execute(
    db,
  );
  return { environmentId: env, resourceId: resource, checkedAt: stamp };
}

it("consumes accepted Overwrites, supersedes a materialized one and returns a stable conflict for a held Deployment", async () => {
  const { b, peOnly, prefix, first, next } = await estate();
  const modern = runner();
  await publish(1, first);
  await modern.deploy(b);
  expect(await job(b)).toMatchObject({ status: "deployed" });
  const firstRequest = await drift(b, peOnly.managedNsgId);
  const secondRequest = await drift(b, prefix.managedNsgId);
  expect(await requestOverwrite(db, tenantId, null, firstRequest)).toBe(202);
  await withDeploymentLease(db, tenantId, b, (conn, guard) =>
    dispatchOverwrites(conn, b, guard, false),
  );
  expect(
    (
      await sql`select status from arm_resource_write where id like 'overwrite/%'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ status: "pending" }]);
  expect(await requestOverwrite(db, tenantId, null, secondRequest)).toBe(202);
  await publish(2, next);
  await modern.deploy(b);
  expect(await job(b)).toMatchObject({
    version: 2,
    status: "failed",
    error: reason,
  });
  expect(
    (
      await sql`select status,attempts from arm_resource_write where id like 'overwrite/%'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ status: "superseded", attempts: 0 }]);
  expect(
    (await sql`select consumed from drift_overwrite`.execute(db)).rows,
  ).toEqual([{ consumed: true }, { consumed: true }]);
  // Let the automatic cooldown expire. Both requests reach the execution
  // fence with the same current readback and would otherwise be eligible.
  await sql`update drift_overwrite set requested_at=now()-interval '25 hours'`.execute(
    db,
  );
  for (let i = 0; i < 2; i++)
    expect(await requestOverwrite(db, tenantId, null, secondRequest)).toBe(409);
  expect(
    (await sql`select from drift_overwrite where not consumed`.execute(db))
      .rows,
  ).toHaveLength(0);
}, 30000);

it.runIf(!!process.env.NSGFW_039B_ROOT)(
  "expires an already running compiled 039b lease and dispatches C to a capable worker",
  async () => {
    const root = process.env.NSGFW_039B_ROOT;
    if (!root) throw Error("Missing compiled 039b worker");
    const module = (path: string) =>
      pathToFileURL(resolve(root, "packages/db/dist", path)).href;
    const old = (await import(
      module("index.js")
    )) as typeof import("@nsgfw/db");
    const legacy = old.openDatabase(address.href);
    try {
      const { c, independent, first, next } = await estate();
      await publish(1, {
        ...first,
        nsgs: first.nsgs.map((n) =>
          n.zoneId === independent.id
            ? {
                ...n,
                inbound: [allow("198.51.100.12", ["prefix", 4]), ...n.inbound],
              }
            : n,
        ),
      });
      function signal() {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => {
          resolve = done;
        });
        return { promise, resolve };
      }
      const entered = signal(),
        resume = signal();
      let sends = 0;
      const running = old.runArmDeployment(
        legacy,
        tenantId,
        c,
        () => {
          sends++;
          return Promise.resolve({
            status: "failed",
            reason: "039b crossed its lease",
          });
        },
        () => Promise.resolve({ status: "confirmed" }),
        async () => {
          entered.resolve();
          await resume.promise;
          return null;
        },
      );
      try {
        await Promise.race([
          entered.promise,
          running.then(() => {
            throw Error("039b stopped before the precheck");
          }),
        ]);
        const claim = () =>
          sql<{
            active: boolean;
            managed_asg_planner: boolean;
          }>`select owner is not null and expires_at>clock_timestamp() active,
          managed_asg_planner from arm_environment_lease where environment_id=${c}`.execute(
            db,
          );
        expect((await claim()).rows).toEqual([
          { active: true, managed_asg_planner: false },
        ]);
        await publish(2, next);
        expect((await claim()).rows).toEqual([
          { active: false, managed_asg_planner: false },
        ]);
      } finally {
        resume.resolve();
        await running;
      }
      expect(sends).toBe(0);
      const oldRun = runner(legacy, old.runArmDeployment);
      await oldRun.deploy(c);
      expect(oldRun.sent).toEqual([]);
      expect(await job(c)).toMatchObject({
        version: 2,
        status: "queued",
        error: null,
      });
      const fake = deploymentFixture(independent.subnetId);
      fake.control.visible = true;
      fake.control.synchronous = true;
      const policy = first.nsgs.find((n) => n.zoneId === independent.id);
      if (!policy) throw Error("Missing independent NSG");
      const baseline = {
        kind: "nsg",
        location: "eastus",
        rules: armSecurityRules(policy),
        tags: { "nsgfw-zone": independent.id },
        flushConnection: false,
      };
      await sql`update deployed_state set arm_state=${JSON.stringify(baseline)}::jsonb where resource_id=${independent.managedNsgId}`.execute(
        db,
      );
      fake.resources.set(independent.managedNsgId, {
        id: independent.managedNsgId,
        etag: '"before"',
        location: "eastus",
        tags: baseline.tags,
        properties: {
          securityRules: baseline.rules,
          provisioningState: "Succeeded",
          flushConnection: false,
        },
      });
      const subnet = fake.resources.get(independent.subnetId);
      if (!subnet) throw Error("Missing independent subnet");
      subnet.properties.networkSecurityGroup = { id: independent.managedNsgId };
      const budget = sharedReadBudget(db);
      const read = azureRead(
        fakeCredential,
        budget,
        driftFixture(independent.subnetId).transport,
      );
      const modern = armDeploymentJobs(
        db,
        tenantId,
        azureEnvironmentAccess(tenantId, read),
        deploymentArm(fakeCredential, budget, fake.transport),
        options.commitPrecheck,
      );
      await expect
        .poll(
          async () => {
            await modern.deploy(tenantId, c);
            return job(c);
          },
          { timeout: 8000 },
        )
        .toMatchObject({ version: 2, status: "deployed", error: null });
      expect(fake.writes).toEqual([independent.managedNsgId]);
      expect(fake.history.at(-1)?.method).toBe("GET");
      expect(
        (
          await sql`select status from arm_deployment where environment_id=${c} and version=1`.execute(
            db,
          )
        ).rows,
      ).toEqual([{ status: "superseded" }]);
    } finally {
      await legacy.destroy();
    }
  },
  30000,
);
