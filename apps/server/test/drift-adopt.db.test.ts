import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { azureEnvironmentAccess, azureRead, deploymentArm } from "@nsgfw/azure";
import { sharedReadBudget } from "@nsgfw/db";
import { armSecurityRules, createTranslationSnapshot } from "@nsgfw/engine";
import type { DriftReport } from "@nsgfw/model/deployments";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { commitPrecheck } from "../src/deployment-precheck.js";
import { driftJobs } from "../src/drift-worker.js";
import {
  addSecondZone,
  allowCommit,
  app,
  base,
  db,
  edit,
  envId,
  inventory,
  origin,
  post,
  readyPreview,
  restartServer,
  session,
  tenantId,
  workspace,
  zone,
} from "./publication-fixture.js";

it("maps a foreign rule into a private scoped Change set and retains the peer Zone Handover", async () => {
  await db
    .updateTable("instance_commit_policy")
    .set({ approval_level: "none" })
    .execute();
  await addSecondZone("peer");
  const translation = await db
    .selectFrom("version_translation")
    .select("nsgs")
    .where("version", "=", 0)
    .executeTakeFirstOrThrow();
  const policy = translation.nsgs.find(
    (n) => n.managedNsgId === zone.managedNsgId,
  );
  if (!policy) throw Error("Missing NSG policy");
  const checkpoint = {
    kind: "nsg",
    location: "eastus",
    tags: {},
    flushConnection: false,
    rules: armSecurityRules(policy),
  };
  const field = "securityRules/portal-rule";
  const differences = [
    {
      field,
      deployed: "null",
      azure: JSON.stringify({
        direction: "inbound",
        access: "allow",
        priority: 150,
        protocol: "tcp",
        sourceAddressPrefix: "10.0.1.0/24",
        destinationAddressPrefix: "10.0.0.0/24",
        sourcePortRange: "*",
        destinationPortRange: "443",
      }),
    },
  ];
  await sql`update deployed_state set arm_state=${JSON.stringify(checkpoint)}::jsonb where environment_id=${envId} and resource_id=${zone.managedNsgId}`.execute(
    db,
  );
  await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source) values(${envId},'nsg',${zone.managedNsgId},${JSON.stringify(checkpoint)}::jsonb,${JSON.stringify(differences)}::jsonb,now(),now(),'poll')`.execute(
    db,
  );
  const id = randomUUID(),
    cookies = await session(id, false),
    other = await session(randomUUID());
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${"zone:" + zone.id},'user',${id},'editor','fixture')`.execute(
    db,
  );
  const item = (
    await app.inject({ url: "/api/deployments/drift", cookies })
  ).json<DriftReport>().resources[0];
  if (!item) throw Error("Missing scoped Drift finding");
  const payload = {
    environmentId: envId,
    resourceId: zone.managedNsgId,
    field,
    checkedAt: item.checkedAt,
  };
  const adopt = (checkedAt: string) =>
    app.inject({
      url: "/api/deployments/drift/adopt",
      method: "POST",
      cookies,
      headers: { origin },
      payload: { ...payload, checkedAt },
    });
  expect((await adopt(new Date(0).toISOString())).statusCode).toBe(409);
  const accepted = await adopt(item.checkedAt);
  expect(accepted.statusCode, accepted.body).toBe(201);
  expect((await adopt(item.checkedAt)).statusCode).toBe(409);
  await readyPreview(cookies);
  const draft = await workspace(cookies);
  expect(draft.rules).toContainEqual(
    expect.objectContaining({
      source: ["peer"],
      destination: [zone.id],
      action: "allow",
    }),
  );
  expect((await workspace(other)).changeSet).toBeNull();
  const summary = await app.inject({
    url: "/api/change-sets/current/preview",
    cookies,
  });
  expect(
    summary.json<{ missingEditorScopes: string[] }>().missingEditorScopes,
  ).toContain("zone:peer");
  const audit = await sql<{
    scopes: string[];
  }>`select scopes from audit_entry where "setId"=${draft.changeSet?.id} and action='adoptDrift' and result='success'`.execute(
    db,
  );
  expect(audit.rows[0]?.scopes).toEqual(
    expect.arrayContaining(["zone:" + zone.id, "zone:peer"]),
  );
});

async function armAdopt() {
  const nsg = zone.managedNsgId.toLowerCase();
  const subnet = zone.subnetId.toLowerCase();
  const policy = createTranslationSnapshot(base, inventory).nsgs.find(
    (n) => n.zoneId === zone.id,
  );
  if (!policy) throw new Error("Missing NSG policy");
  const rules = armSecurityRules(policy);
  await db
    .updateTable("deployed_state")
    .set({
      arm_state: JSON.stringify({
        kind: "nsg",
        rules,
        location: "westeurope",
        tags: { "nsgfw-version": "0" },
        flushConnection: false,
      }),
    })
    .where("environment_id", "=", envId)
    .where("kind", "=", "nsg")
    .execute();
  const fake = driftFixture(subnet);
  fake.resources.set(nsg, {
    id: nsg,
    etag: '"before"',
    location: "westeurope",
    tags: { "nsgfw-version": "0" },
    properties: {
      provisioningState: "Succeeded",
      flushConnection: false,
      securityRules: structuredClone(rules),
    },
  });
  const association = fake.resources.get(subnet);
  if (!association) throw new Error("Missing subnet fixture");
  association.properties.networkSecurityGroup = { id: nsg };
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "offline",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const budget = sharedReadBudget(db);
  const read = azureRead(credential, budget, fake.transport);
  const arm = deploymentArm(credential, budget, fake.writer);
  const drift = driftJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    read,
    arm,
  );
  await restartServer("app", {
    commitPrecheck: commitPrecheck(db, tenantId, {
      get: (id) => arm.get(id),
      nsgUsage: () => Promise.resolve({ currentValue: 1, limit: 5000 }),
    }),
  });
  await drift.observe(tenantId, envId);

  // Someone adds a rule in the portal.
  const resource = fake.resources.get(nsg);
  if (!resource) throw new Error("Missing NSG fixture");
  resource.properties.securityRules = [
    {
      name: "portal-https",
      properties: {
        priority: 3000,
        direction: "Inbound",
        access: "Allow",
        protocol: "Tcp",
        sourcePortRange: "*",
        sourceAddressPrefix: "203.0.113.0/24",
        destinationAddressPrefix: zone.prefixes[0],
        destinationPortRange: "443",
      },
    },
    ...rules,
  ];
  fake.changes(nsg);
  await sql`update drift_check set polled_through=now()-interval '6 minutes' where environment_id=${envId}`.execute(
    db,
  );
  await drift.observe(tenantId, envId);
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const item = (
    await app.inject({ url: "/api/deployments/drift", cookies: owner })
  )
    .json<DriftReport>()
    .resources.find((r) => r.resourceId === nsg);
  if (!item) throw new Error("Missing ARM Drift");
  const adopt = await app.inject({
    method: "POST",
    url: "/api/deployments/drift/adopt",
    headers: { origin },
    cookies: owner,
    payload: {
      environmentId: envId,
      resourceId: nsg,
      checkedAt: item.checkedAt,
      field: "securityRules/portal-https",
    },
  });
  expect(adopt.statusCode, adopt.body).toBe(201);
  await readyPreview(owner);
  const deploy = async () => {
    const jobs = armDeploymentJobs(
      db,
      tenantId,
      azureEnvironmentAccess(tenantId, read),
      arm,
    );
    fake.control.synchronous = true;
    for (let i = 0; i < 4; i++) await jobs.deploy(tenantId, envId);
    return (
      await sql<{
        status: string;
        error: string | null;
      }>`select status,error from arm_deployment where environment_id=${envId} order by version desc limit 1`.execute(
        db,
      )
    ).rows[0];
  };
  return { nsg, fake, owner, deploy };
}

async function draftOf(owner: Awaited<ReturnType<typeof session>>) {
  const ws = await workspace(owner);
  if (!ws.changeSet) throw new Error("Missing Adopt Change set");
  return {
    setId: ws.changeSet.id,
    revision: ws.changeSet.revision,
    token: ws.token,
    description: "Adopt portal HTTPS",
  };
}

it("deploys an ARM Adopt past stage 1, stage 2 and the write of the NSG that still shows the foreign rule", async () => {
  const { nsg, fake, owner, deploy } = await armAdopt();

  // Stage 1 accepts the adopted rule that Azure still shows.
  const committed = await post(app, owner, await draftOf(owner));
  expect(committed.statusCode, committed.body).toBe(201);

  // Stage 2 and the write accept it too, and the write replaces it.
  expect(await deploy()).toMatchObject({ status: "deployed", error: null });
  expect(fake.writes).toEqual([nsg]);
  const written = fake.resources.get(nsg)?.properties.securityRules as {
    name: string;
    properties: Record<string, unknown>;
  }[];
  expect(written.map((r) => r.name)).not.toContain("portal-https");
  expect(written).toContainEqual(
    expect.objectContaining({
      properties: expect.objectContaining({
        access: "Allow",
        destinationPortRange: "443",
      }) as unknown,
    }),
  );
}, 60_000);

it.each(["keep", "disable", "delete"] as const)(
  "accepts the adopted ARM Drift only while the Change set keeps the adopted rule unchanged (%s)",
  async (change) => {
    const { nsg, fake, owner, deploy } = await armAdopt();
    const ws = await workspace(owner);
    const adopted = ws.rules.find(
      (r) => !base.rules.some((b) => b.id === r.id),
    );
    if (!adopted) throw new Error("Missing adopted rule");
    if (change !== "keep") {
      const action = await app.inject({
        method: "POST",
        url: "/api/rules/actions",
        headers: { origin },
        cookies: owner,
        payload: { token: ws.token, verb: change, ids: [adopted.id] },
      });
      expect(action.statusCode, action.body).toBe(200);
    }
    // Another edit keeps a write on the same NSG.
    await edit(owner, "adopt-extra", "Extra on the adopted NSG", "create");
    const draft = await draftOf(owner);
    const committed = await post(app, owner, draft);
    if (change === "keep") {
      expect(committed.statusCode, committed.body).toBe(201);
      expect(await deploy()).toMatchObject({ status: "deployed", error: null });
      expect(fake.writes).toEqual([nsg]);
      return;
    }
    // Stage 1 treats the foreign rule as Drift again.
    expect(committed.statusCode).toBe(409);
    expect(committed.json()).toMatchObject({ reason: "precheckFailed" });
    expect(committed.json<{ detail: string }>().detail.toLowerCase()).toBe(
      "drift: " + nsg,
    );

    // Without stage 1 the Commit drops the adoption: stage 2 fails and nothing is written.
    const adoptions = async () =>
      (
        await sql<{
          environment_id: string;
          resource_id: string;
          difference: unknown;
          adopted: unknown;
        }>`select environment_id,resource_id,difference,adopted from drift_adoption where set_id=${draft.setId}`.execute(
          db,
        )
      ).rows;
    const recorded = await adoptions();
    await restartServer("app", {});
    const unchecked = await post(app, owner, draft);
    expect(unchecked.statusCode, unchecked.body).toBe(201);
    expect(await adoptions()).toHaveLength(0);
    // A replica without 049 keeps the adoption; stage 2 does not take it either.
    for (const row of recorded)
      await sql`insert into drift_adoption(set_id,environment_id,resource_id,difference,adopted)
        values(${draft.setId},${row.environment_id},${row.resource_id},
          ${JSON.stringify(row.difference)}::jsonb,${JSON.stringify(row.adopted)}::jsonb)`.execute(
        db,
      );
    expect(recorded).toHaveLength(1);
    expect(await deploy()).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^Drift/) as unknown,
    });
    expect(fake.writes).toEqual([]);
  },
  60_000,
);
