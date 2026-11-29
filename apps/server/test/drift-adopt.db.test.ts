import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { armSecurityRules } from "@nsgfw/engine";
import type { DriftReport } from "@nsgfw/model/deployments";
import {
  addSecondZone,
  app,
  db,
  envId,
  origin,
  readyPreview,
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
