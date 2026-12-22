import { createHash, randomUUID } from "node:crypto";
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
  closingWrites,
  publicationLock,
} from "../../../packages/db/src/deployment-plan.js";
import { withDeploymentLease } from "../../../packages/db/src/deployment-lease.js";
import { applyManualRecovery } from "../../../packages/db/src/instance-recovery.js";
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
  previous039bModule,
  session,
  subscriptionId,
  tenantId,
  zone,
} from "./publication-fixture.js";

const nicResource = zone.vnetId.replace(
  "/virtualnetworks/estate",
  "/networkinterfaces/test-nic",
);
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

async function publish(
  version: number,
  snapshot: TranslationSnapshot,
  prepare?: (trx: Parameters<typeof publishVersion>[0]) => Promise<void>,
) {
  const setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await prepare?.(trx);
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
      [
        ...translationValues(snapshot),
        { kind: "setting", id: "settleSeconds", value: 1 },
      ],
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
        id: nicResource,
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
  return { b, c, prefix, peOnly, independent, first, next, asg };
}

type Estate = Awaited<ReturnType<typeof estate>>;
// ADR 0022: V1 is deployed everywhere, a person commits V2 and the tool a
// closing V3. The writes carry no policy, so none proves that it closes.
it.each<{
  name: string;
  exempt: boolean;
  /** The Rules, Zones or membership that V2 changes. */
  change: (e: Estate) => Partial<Record<"open" | "rehome", Zone>> & {
    members?: true;
  };
  /** How V2 ended in the Environment of V3. */
  second?: "deployed" | "running" | "failed" | "superseded";
  env: (e: Estate) => string;
  writes: (e: Estate) => [resource: string, kind: string, status?: string][];
}>([
  {
    name: "a Rule in another Environment",
    exempt: true,
    change: (e) => ({ open: e.independent }),
    env: (e) => e.b,
    writes: (e) => [[e.prefix.managedNsgId, "updateNsg"]],
  },
  {
    name: "an NSG that the Deployment does not write",
    exempt: true,
    change: (e) => ({ open: e.peOnly }),
    second: "failed",
    env: (e) => e.b,
    writes: (e) => [[e.prefix.managedNsgId, "updateNsg"]],
  },
  {
    name: "a deployed opening",
    exempt: true,
    change: (e) => ({ open: e.prefix }),
    second: "deployed",
    env: (e) => e.b,
    writes: (e) => [[e.prefix.managedNsgId, "updateNsg"]],
  },
  ...(["running", "failed", "superseded", undefined] as const).map(
    (second) => ({
      name: "an opening whose Deployment is " + (second ?? "missing"),
      exempt: false,
      change: (e: Estate) => ({ open: e.prefix }),
      ...(second && { second }),
      env: (e: Estate) => e.b,
      writes: (e: Estate): [string, string][] => [
        [e.prefix.managedNsgId.toUpperCase(), "updateNsg"],
      ],
    }),
  ),
  {
    name: "an opening next to the one write that is retried",
    exempt: false,
    change: (e) => ({ open: e.prefix }),
    env: (e) => e.b,
    writes: (e) => [
      [e.prefix.managedNsgId, "updateNsg", "confirmed"],
      [e.peOnly.managedNsgId, "updateNsg"],
    ],
  },
  {
    name: "membership that the Deployment writes",
    exempt: false,
    change: () => ({ members: true }),
    env: () => envId,
    writes: () => [[nicResource, "updateNic"]],
  },
  {
    name: "membership in another Environment",
    exempt: true,
    change: () => ({ members: true }),
    env: (e) => e.b,
    writes: (e) => [[e.prefix.managedNsgId, "updateNsg"]],
  },
  ...(["updateNsg", "updateNic"] as const).map((kind) => ({
    name: "a re-home before " + kind,
    exempt: false,
    change: (e: Estate) => ({ rehome: { ...e.prefix, environmentId: e.c } }),
    env: (e: Estate) => e.c,
    writes: (e: Estate): [string, string][] => [
      [kind === "updateNic" ? nicResource : e.prefix.managedNsgId, kind],
    ],
  })),
])(
  "judges the writes of a closing Commit after a person's Commit with $name",
  async ({ exempt, change, second, env, writes }) => {
    const e = await estate();
    const id = env(e);
    const { open, rehome, members } = change(e);
    const nsgs = e.first.nsgs.map((n) => {
      const next = e.next.nsgs.find((m) => m.zoneId === n.zoneId);
      return n.zoneId === open?.id && next ? next : n;
    });
    const zones = e.first.base.zones.map((z) =>
      z.id === rehome?.id ? rehome : z,
    );
    const { addresses } = members ? e.next.base : e.first.base;
    const changed = {
      ...e.first,
      nsgs,
      base: { ...e.first.base, zones, addresses },
    };
    await publish(1, e.first);
    await publish(2, changed);
    await publish(3, changed);
    await sql`update version_commit set terraform_close_only=true where number=3`.execute(
      db,
    );
    await sql`delete from arm_deployment where environment_id=${id}`.execute(
      db,
    );
    await sql`insert into arm_deployment(environment_id,version,status) select ${id},v,s
      from (values(1,'deployed'),(2,${second ?? null}),(3,'running')) d(v,s) where s is not null`.execute(
      db,
    );
    const rows = writes(e).map(([resource, kind, status = "pending"], i) => ({
      id: "w" + String(i),
      resource,
      kind,
      status,
    }));
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,dependencies,scopes,status)
      select ${id},3,id,0,resource,kind,'[]','[]',status
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) w(id text,resource text,kind text,status text)`.execute(
      db,
    );
    const open3 = rows.filter((w) => w.status === "pending").map((w) => w.id);
    expect([...((await closingWrites(db, tenantId, id, 3)) ?? [])]).toEqual(
      exempt ? open3 : [],
    );
  },
);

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

async function deployAll(
  modern: ReturnType<typeof runner>,
  envs: string[],
  version: number,
) {
  await expect
    .poll(
      async () => {
        for (const env of envs) await modern.deploy(env);
        return Promise.all(envs.map(async (env) => await job(env)));
      },
      { timeout: 30000, interval: 200 },
    )
    .toMatchObject(envs.map(() => ({ version, status: "deployed" })));
}

it("orders local and cross-VNet NSG writes behind the member steps through a Leave while PE-only and independent writes finish", async () => {
  const { b, c, prefix, peOnly, independent, next, asg } = await estate();
  await publish(1, next);
  const modern = runner();
  for (const env of [b, c]) await modern.deploy(env);
  // B's prefix NSG changes a flow of the joining interface's IP and waits
  // for the member step in the other Environment.
  expect(modern.sent.sort()).toEqual(
    [peOnly.managedNsgId, independent.managedNsgId].sort(),
  );
  expect(await job(c)).toMatchObject({ status: "deployed" });
  expect(await job(b)).toMatchObject({ status: "waiting" });
  await deployAll(modern, [envId, b], 1);
  const sent = modern.sent.map((id) => id.toLowerCase());
  const at = (id: string) => sent.indexOf(id.toLowerCase());
  expect(at(asg)).toBeLessThan(at(nicResource));
  expect(at(nicResource)).toBeLessThan(at(zone.managedNsgId));
  expect(at(nicResource)).toBeLessThan(at(prefix.managedNsgId));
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
  modern.sent.length = 0;
  await publish(2, leave);
  await deployAll(modern, [envId, b], 2);
  const left = modern.sent.map((id) => id.toLowerCase());
  const after = (id: string) => left.indexOf(id.toLowerCase());
  expect(left.filter((id) => id === nicResource.toLowerCase())).toHaveLength(1);
  expect(after(nicResource)).toBeLessThan(after(zone.managedNsgId));
  expect(after(nicResource)).toBeLessThan(after(peOnly.managedNsgId));
  expect(after(zone.managedNsgId)).toBeLessThan(after(asg));
  expect(left).not.toContain(prefix.managedNsgId.toLowerCase());
  // The interface keeps an empty row for waits in other Environments.
  expect(
    (
      await sql`select kind,value->'asgs' asgs from deployed_member where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ kind: "nic", asgs: [] }]);
}, 60000);

it("creates the Managed ASG for an IPv6-only NIC before its NSG reference without a membership write", async () => {
  const { b, c, next, prefix, peOnly, independent, asg } = await estate();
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
  expect(modern.sent).toEqual([
    asg,
    zone.managedNsgId,
    ...[prefix.managedNsgId, peOnly.managedNsgId].sort(),
    independent.managedNsgId,
  ]);
  expect(await job(envId)).toMatchObject({ status: "deployed" });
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

it("consumes accepted Overwrites, supersedes a materialized one and returns a stable conflict while Managed ASG pins are held", async () => {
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
  // B's prefix NSG waits for the member step of the other Environment.
  expect(await job(b)).toMatchObject({
    version: 2,
    status: "waiting",
    error: null,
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

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function liveArm(z: Zone, first: TranslationSnapshot) {
  const fake = deploymentFixture(z.subnetId);
  fake.control.visible = true;
  fake.control.synchronous = true;
  const policy = first.nsgs.find((n) => n.zoneId === z.id);
  if (!policy) throw Error("Missing baseline NSG");
  const baseline = {
    kind: "nsg",
    location: "eastus",
    rules: armSecurityRules(policy),
    tags: { "nsgfw-zone": z.id },
    flushConnection: false,
  };
  await sql`update deployed_state set arm_state=${JSON.stringify(baseline)}::jsonb where resource_id=${z.managedNsgId}`.execute(
    db,
  );
  fake.resources.set(z.managedNsgId, {
    id: z.managedNsgId,
    etag: '"before"',
    location: "eastus",
    tags: baseline.tags,
    properties: {
      securityRules: baseline.rules,
      provisioningState: "Succeeded",
      flushConnection: false,
    },
  });
  const subnet = fake.resources.get(z.subnetId);
  if (!subnet) throw Error("Missing baseline subnet");
  subnet.properties.networkSecurityGroup = { id: z.managedNsgId };
  return fake;
}

it.runIf(!!process.env.NSGFW_039B_ROOT)(
  "expires an already running compiled 039b lease and dispatches C to a capable worker",
  async () => {
    const old = (await import(
      previous039bModule("packages/db/dist/index.js")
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
      const fake = await liveArm(independent, first);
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

it
  .runIf(!!process.env.NSGFW_039B_ROOT)
  .each(["issued permit", "active transport", "abandoned transport"] as const)(
  "serializes a managed publication with the compiled 039b %s",
  async (ordering) => {
    const { b, c, prefix, peOnly, independent, first, next } = await estate();
    const oldDb = (await import(
      previous039bModule("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const oldAzure = (await import(
      previous039bModule("packages/azure/dist/index.js")
    )) as typeof import("@nsgfw/azure");
    const oldServer = (await import(
      previous039bModule("apps/server/dist/arm-deployment.js")
    )) as typeof import("../src/arm-deployment.js");
    const legacy = oldDb.openDatabase(address.href);
    const paused = signal(),
      resume = signal();
    let worker: Promise<void> | undefined;
    try {
      const ordinary = {
        ...first,
        nsgs: first.nsgs.map((n) =>
          n.zoneId === prefix.id
            ? {
                ...n,
                inbound: [allow("10.0.0.21", ["prefix", 4]), ...n.inbound],
              }
            : n,
        ),
      };
      await publish(1, ordinary);
      const fake = await liveArm(prefix, first);
      for (const [id, resource] of (await liveArm(peOnly, first)).resources)
        fake.resources.set(id, resource);
      const budget = oldDb.sharedReadBudget(legacy);
      const access = oldAzure.azureEnvironmentAccess(
        tenantId,
        oldAzure.azureRead(
          fakeCredential,
          budget,
          driftFixture(prefix.subnetId).transport,
        ),
      );
      const adapter = oldAzure.deploymentArm(fakeCredential, budget, {
        async sendRequest(request) {
          if (ordering !== "issued permit" && request.method === "PUT") {
            paused.resolve();
            await resume.promise;
          }
          return fake.transport.sendRequest(request);
        },
      });
      const jobs = oldServer.armDeploymentJobs(
        legacy,
        tenantId,
        access,
        {
          ...adapter,
          write(id, live, target, permit, gate) {
            if (!gate) throw Error("Missing 039b Recovery dispatch gate");
            return adapter.write(id, live, target, permit, async (send) => {
              if (ordering === "issued permit") {
                paused.resolve();
                await resume.promise;
              }
              return gate(send);
            });
          },
        },
        options.commitPrecheck,
      );
      worker = jobs.deploy(tenantId, b);
      await Promise.race([
        paused.promise,
        worker.then(() => {
          throw Error("039b finished before dispatch");
        }),
      ]);
      const intent =
        await sql`select l.managed_asg_planner,l.managed_asg_takeover_at,w.status,w.confirmed_at
        from arm_write_budget s join arm_resource_write w on (w.version,w.id)=(s.version,s.write_id)
        join arm_environment_lease l on l.environment_id=s.environment_id
        where s.environment_id=${b} and s.closed_at is null`.execute(db);
      expect(intent.rows).toEqual([
        {
          managed_asg_planner: false,
          managed_asg_takeover_at: null,
          status: "inflight",
          confirmed_at: null,
        },
      ]);
      // An independent ordinary release can commit while this permit is out.
      // Its new version preserves B's outstanding target.
      const version = ordering === "issued permit" ? 3 : 2;
      if (version === 3) await publish(2, ordinary);
      await expect(publish(version, next)).rejects.toMatchObject({
        code: "55P03",
      });
      if (ordering === "active transport") {
        resume.resolve();
        await worker;
        await expect
          .poll(
            async () => {
              await jobs.deploy(tenantId, b);
              return job(b);
            },
            { timeout: 8000 },
          )
          .toMatchObject({ version: 1, status: "deployed" });
        expect(fake.writes).toEqual([prefix.managedNsgId]);
        await publish(version, next);
      } else {
        // Takeover releases the open regional slot. The old caller can still
        // resume at the gate or complete an already entered transport.
        await sql`update arm_environment_lease set expires_at=clock_timestamp() where environment_id=${b}`.execute(
          db,
        );
        await withDeploymentLease(db, tenantId, b, () => Promise.resolve());
        expect(
          (
            await sql`select from arm_write_budget where environment_id=${b} and closed_at is null`.execute(
              db,
            )
          ).rows,
        ).toEqual([]);
        await expect(publish(version, next)).rejects.toMatchObject({
          code: "55P03",
          message: "Managed ASG publication awaits an ARM write permit",
        });
        await expect
          .poll(
            async () =>
              (
                await sql<{
                  elapsed: boolean;
                }>`select managed_asg_takeover_at + interval '15 seconds' <= clock_timestamp() elapsed
          from arm_environment_lease where environment_id=${b}`.execute(db)
              ).rows[0]?.elapsed,
            { timeout: 20000, interval: 250 },
          )
          .toBe(true);
        if (ordering === "abandoned transport") {
          await expect(publish(version, next)).rejects.toMatchObject({
            code: "55P03",
            message: "Managed ASG publication awaits an ARM send",
          });
          resume.resolve();
          await worker;
        }
        await publish(version, next);
        resume.resolve();
        await worker;
        expect(fake.writes).toEqual(
          ordering === "issued permit" ? [] : [prefix.managedNsgId],
        );
      }
      const state =
        await sql`select confirmed_at is not null as confirmed from arm_resource_write
        where version=1 and environment_id=${b} and resource_id=${prefix.managedNsgId}`.execute(
          db,
        );
      expect(state.rows).toEqual([
        { confirmed: ordering === "active transport" },
      ]);
      const modern = runner();
      await modern.deploy(c);
      expect(modern.sent).toEqual([independent.managedNsgId]);
      expect(await job(c)).toMatchObject({ version, status: "deployed" });
    } finally {
      resume.resolve();
      try {
        await worker;
      } finally {
        await legacy.destroy();
      }
    }
  },
  45000,
);

it.runIf(!!process.env.NSGFW_039B_ROOT)(
  "releases publication locks for an authorized 039b Recovery Overwrite waiting on its Session",
  async () => {
    const { next } = await estate();
    const old = (await import(
      previous039bModule("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const peer = old.openDatabase(address.href);
    const admin = randomUUID();
    const cookies = await session(admin);
    const sessionHash = createHash("sha256")
      .update(cookies["__Host-nsgfw-session"])
      .digest("base64url");
    await withDeploymentLease(db, tenantId, envId, () => Promise.resolve());
    // A past takeover still needs proof that the Recovery transport is idle.
    await sql`update arm_environment_lease set managed_asg_takeover_at='-infinity' where environment_id=${envId}`.execute(
      db,
    );
    const endedBy = await session(randomUUID());
    const endingSession = createHash("sha256")
      .update(endedBy["__Host-nsgfw-session"])
      .digest("base64url");
    const active = await sql<{
      since: Date;
    }>`update instance_recovery set since=clock_timestamp(),reason='fixture' returning since`.execute(
      db,
    );
    const endSince = active.rows[0]?.since.toISOString();
    if (!endSince) throw Error("Missing Recovery start");
    let overwrite: Promise<string | undefined> | undefined;
    try {
      await expect(
        publish(1, next, async (trx) => {
          const { rows } = await sql<{
            pid: number;
          }>`select pg_backend_pid() pid from auth_session where session_hash=${sessionHash} for update`.execute(
            trx,
          );
          const holder = rows[0]?.pid;
          if (!holder) throw Error("Missing fixture Session");
          overwrite = old.withRecoveryWrite(
            peer,
            {
              kind: "overwrite",
              tenantId,
              actor: { id: admin, sessionHash },
              environmentId: envId,
              resourceId: zone.managedNsgId,
            },
            (id) => Promise.resolve(id),
          );
          await expect
            .poll(
              async () =>
                (
                  await sql`select from pg_locks where locktype='advisory' and classid=1314080582 and objid=95
          and mode='ShareLock' and granted and ${holder}::int=any(pg_blocking_pids(pid))`.execute(
                    db,
                  )
                ).rows.length,
              { timeout: 5000 },
            )
            .toBe(1);
          // Another admin ends Recovery after the Overwrite reads its mode.
          // The publisher now enters normally with the Session row still locked.
          const ended = await db.transaction().execute((tx) =>
            applyManualRecovery(tx, () => {}, tenantId, endingSession, {
              endSince,
              recoveryReason: "Fixture recovery complete",
            }),
          );
          expect(ended.status).toBe(204);
        }),
      ).rejects.toMatchObject({
        code: "55P03",
        message: "Managed ASG publication awaits an ARM send",
      });
      expect(await overwrite).toBe(zone.managedNsgId);
      expect(
        (await sql`select from version_commit where number=1`.execute(db)).rows,
      ).toEqual([]);
    } finally {
      try {
        await overwrite;
      } finally {
        await peer.destroy();
      }
    }
  },
  20000,
);
