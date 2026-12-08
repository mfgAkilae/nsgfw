import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  createTranslationSnapshot,
  versionWriteState,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import { anyService, type AddressObject, type Zone } from "@nsgfw/model";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import {
  app,
  approvalKey,
  base,
  db,
  edit,
  envId,
  inventory,
  origin,
  post,
  session,
  subscriptionId,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

// ADR 0007: "a Change set adds 'group G → Zone db allow', db's approver
// approves it, and another Commit then widens G, which is no conflict" — the
// Rebase must then reset db's Approval. A Managed ASG object translates to an
// ASG reference, so the NSG rule text stays the same while G's members grow.
const actor = { id: randomUUID(), name: "Managed ASG widening fixture" };
const network =
  "/subscriptions/" +
  subscriptionId +
  "/resourcegroups/test/providers/microsoft.network/";
const nicId = (name: string) => network + "networkinterfaces/" + name;
const asgId = (name: string) =>
  network + "applicationsecuritygroups/asg-" + name + "-estate";
const data: Zone = {
  ...zone,
  id: "data",
  name: "Data",
  subnetId: zone.vnetId + "/subnets/data",
  managedNsgId: network + "networksecuritygroups/nsg-data",
  prefixes: ["10.0.1.0/24"],
};
const ips: Record<string, string> = {
  "vm-web1": "10.0.0.4",
  "vm-app1": "10.0.0.6",
};
const facts = {
  ...inventory,
  subnets: [zone, data].map((z) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes: z.prefixes,
    region: "eastus",
    // Without private endpoints and ASG limits a Zone writes ASG references.
    privateEndpointIps: [],
    asgUnsupported: false,
  })),
};
type ManagedObject = Extract<AddressObject, { kind: "managedAsg" }>;
function admins(members: string[]): ManagedObject {
  return {
    kind: "managedAsg",
    id: "admins",
    name: "admins",
    workloads: members.map((name) => ({
      kind: "nic" as const,
      id: nicId(name),
      name,
      vnetId: zone.vnetId,
      environmentId: envId,
      managedAsgId: asgId("admins"),
      addresses: [{ subnetId: zone.subnetId, address: ips[name] ?? "" }],
    })),
  };
}
const version = (members: string[]): TranslationSnapshot =>
  createTranslationSnapshot(
    { ...base, zones: [zone, data], addresses: [admins(members)] },
    facts,
  );

async function publishDirect(number: number, snapshot: TranslationSnapshot) {
  const setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},${number - 1},1)`.execute(
      trx,
    );
    await publishVersion(
      trx,
      number,
      actor,
      { setId, revision: 1, token: "test", description: "Managed ASG" },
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

async function seedDeployed() {
  // The tool may write Managed ASG membership in this subscription.
  await sql`insert into permission_check(environment_id,scope,role,missing,unverified,asg_writer) values
    (${envId},${"/subscriptions/" + subscriptionId},'Writer','{}','{}','{"missing":[],"unverified":[]}')`.execute(
    db,
  );
  const deployed = versionWriteState(version([]));
  for (const z of [zone, data]) {
    const policy = deployed.nsgs.find((n) => n.zoneId === z.id);
    const subnet = deployed.subnets.find((s) => s.zoneId === z.id);
    if (!policy || !subnet) throw Error("Missing baseline");
    for (const [kind, id, value] of [
      ["nsg", z.managedNsgId, policy],
      ["subnet", z.subnetId, subnet],
    ] as const)
      await sql`insert into deployed_state(environment_id,kind,resource_id,value) values(${envId},${kind},${id},${JSON.stringify(value)}::jsonb)
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value`.execute(
        db,
      );
  }
}

async function decide(
  cookies: Cookies,
  setId: string,
  decision: "submit" | "approve",
  revision: number,
) {
  const path = "/api/change-sets/" + setId;
  return app.inject({
    method: "POST",
    url: path + "/decision",
    cookies,
    headers: { origin },
    payload: {
      decision,
      revision,
      ...(decision === "approve" && {
        approvalKey: await approvalKey(cookies, path, revision),
      }),
    },
  });
}

async function liveApprovals(setId: string) {
  return (
    await sql<{
      scope: string;
    }>`select scope from change_set_approval where set_id=${setId} and invalidated_at is null order by scope`.execute(
      db,
    )
  ).rows.map((r) => r.scope);
}

it("resets a Zone's Approval when a later Commit adds members to the Managed ASG its new Rule allows", async () => {
  await seedDeployed();
  await publishDirect(1, version(["vm-web1"]));
  const owner = await session(randomUUID()),
    approver = await session(randomUUID());
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/instance/approval",
        cookies: owner,
        headers: { origin },
        payload: { level: "four-eyes" },
      })
    ).statusCode,
  ).toBe(204);
  // The draft allows the Managed ASG "admins" (vm-web1) into Zone data.
  const draft = await edit(
    owner,
    "rdp",
    "Admins to data",
    "create",
    {
      action: "allow",
      source: ["admins"],
      destination: [data.id],
      service: [anyService.id],
    },
    false,
  );
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url:
              "/api/change-sets/" +
              draft.setId +
              "/previews/" +
              String(draft.revision),
            cookies: owner,
          })
        ).json<{ artifact: { status: string } | null }>().artifact,
      { timeout: 15000 },
    )
    .toMatchObject({ status: "ready" });
  const reviewed = (
    await app.inject({
      url:
        "/api/change-sets/" +
        draft.setId +
        "/previews/" +
        String(draft.revision),
      cookies: owner,
    })
  ).json<{
    artifact: {
      preview: {
        nsgs: {
          managedNsgId: string;
          rules: { after?: { rule: { source: string[] } } }[];
        }[];
      };
    };
  }>();
  // data's inbound rule names the Managed ASG, not the member addresses.
  expect(
    reviewed.artifact.preview.nsgs
      .find((n) => n.managedNsgId === data.managedNsgId)
      ?.rules.map((r) => r.after?.rule.source),
  ).toEqual([[asgId("admins")]]);
  const list = (
    await app.inject({ url: "/api/change-sets", cookies: owner })
  ).json<{ token: string }>();
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/change-sets/" + draft.setId + "/details",
        cookies: owner,
        headers: { origin },
        payload: { token: list.token, description: "Admins", ticket: "" },
      })
    ).statusCode,
  ).toBe(204);
  const submitted = await decide(owner, draft.setId, "submit", draft.revision);
  expect(submitted.statusCode, submitted.body).toBe(204);
  const approved = await decide(
    approver,
    draft.setId,
    "approve",
    draft.revision,
  );
  expect(approved.statusCode, approved.body).toBe(204);
  expect(await liveApprovals(draft.setId)).toContain("zone:" + data.id);

  // Another Commit widens "admins" by vm-app1. No Rule, Object or Zone of
  // the draft changed, so the Rebase is clean.
  await publishDirect(2, version(["vm-web1", "vm-app1"]));
  const rebased = (
    await sql<{
      base_version: number;
      revision: number;
    }>`select base_version,revision from change_set where id=${draft.setId}`.execute(
      db,
    )
  ).rows[0];
  expect(rebased?.base_version).toBe(2);
  const conflicts =
    await sql`select from rebase_conflict where set_id=${draft.setId} and resolved_revision is null`.execute(
      db,
    );
  expect(conflicts.rows).toHaveLength(0);
  // data's approver approved traffic from vm-web1 only. The rebased Change
  // set now also allows vm-app1 into data, so that Approval must not stand.
  expect(await liveApprovals(draft.setId)).not.toContain("zone:" + data.id);

  // Without the reset the earlier Approval publishes the widened flow.
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: owner,
          })
        ).json<{ summary: { status: string } | null; revision: number }>(),
      { timeout: 15000 },
    )
    .toMatchObject({ summary: { status: "ready" } });
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: owner,
    })
  ).json<{ revision: number; token: string; setId: string }>();
  const committed = await post(app, owner, {
    setId: current.setId,
    revision: current.revision,
    token: current.token,
    description: "Admins",
  });
  expect(committed.statusCode, committed.body).toBe(403);
  expect(committed.json()).toEqual({ reason: "approvalRequired" });
}, 60000);
