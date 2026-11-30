import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  publishApprovedExpiries,
  saveNetworkRead,
  submitPreparedExpiries,
} from "@nsgfw/db";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import {
  addSecondZone,
  allowCommit,
  app,
  db,
  edit,
  envId,
  inventory,
  options,
  origin,
  post,
  restartServer,
  session,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

it("retains a 101st observed ASG reference in scoped Review until the operator frees a reference", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  await addSecondZone("peer", zone.settings.egressPosture, true);
  const memberSubnet = zone.subnetId + "-members";
  const member = (i: number) => ({
    id: zone.managedNsgId.replace(
      /networksecuritygroups\/.+$/,
      "networkinterfaces/nic-" + String(i),
    ),
    addresses: [
      {
        address: "10.0.2." + String(i + 1),
        subnetId: memberSubnet,
        vnetId: zone.vnetId,
      },
    ],
  });
  const groups = Array.from({ length: 101 }, (_, i) => ({
    id: zone.managedNsgId.replace(
      /networksecuritygroups\/.+$/,
      "applicationsecuritygroups/asg-" + String(i),
    ),
    members: i < 100 ? [member(i)] : [],
    ipv6OnlyMemberIds: [],
  }));
  const addresses = groups.map(({ id }, i) => ({
    kind: "externalAsg",
    id: "asg-" + String(i),
    name: "ASG " + String(i),
    asgId: id,
  }));
  const subnet = {
    id: zone.subnetId,
    vnetId: zone.vnetId,
    name: "edge",
    region: "eastus",
    prefixes: zone.prefixes,
    privateEndpointNetworkPolicies: "Enabled" as const,
    privateEndpointIps: [],
    nsgId: zone.managedNsgId,
    reasons: [],
  };
  const network: NetworkObservation = {
    externalAsgs: groups,
    subnets: [
      subnet,
      {
        ...subnet,
        id: zone.subnetId + "-b",
        name: "peer",
        prefixes: ["10.0.1.0/24"],
        nsgId: zone.managedNsgId + "-b",
      },
      {
        ...subnet,
        id: memberSubnet,
        name: "members",
        prefixes: ["10.0.2.0/24"],
        nsgId: null,
      },
    ],
    vnets: inventory.vnets.map((v) => ({
      ...v,
      name: "estate",
      region: "eastus",
    })),
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
  };
  // Seed the large, already-published address catalog. Author the Rule and all
  // subsequent changes through the same API and inventory writer as production.
  await db
    .insertInto("rule_base_value")
    .values(
      addresses.map((value) => ({
        kind: "address",
        id: value.id,
        value: JSON.stringify(value),
        first_version: 0,
        end_version: null,
      })),
    )
    .execute();
  await db
    .updateTable("legacy_version_translation")
    .set({
      inventory: JSON.stringify({
        ...inventory,
        subnets: network.subnets.map(
          ({
            id,
            vnetId,
            region,
            prefixes,
            privateEndpointNetworkPolicies,
            privateEndpointIps,
          }) => ({
            id,
            vnetId,
            region,
            prefixes,
            privateEndpointNetworkPolicies,
            privateEndpointIps,
            asgUnsupported: false,
          }),
        ),
        // Modern NSG placement needs affirmative support and PE absence.
        privateEndpointSubnetIds: network.privateEndpointSubnetIds,
        externalAsgs: groups,
      }),
    })
    .where("version", "=", 0)
    .execute();
  const { revision } = await db
    .selectFrom("environment")
    .select("revision")
    .where("id", "=", envId)
    .executeTakeFirstOrThrow();
  const poll = () => saveNetworkRead(db, envId, revision, network);
  await poll();
  const rule = {
    action: "allow" as const,
    source: addresses.map((a) => a.id),
    destination: [zone.id],
  };
  const first = await post(
    app,
    admin,
    await edit(admin, "access", "ASG access", "create", rule),
  );
  expect(first.statusCode, first.body).toBe(201);
  const translation = (version: number) =>
    db
      .selectFrom("version_translation")
      .select(["usage", "inventory"])
      .where("version", "=", version)
      .executeTakeFirstOrThrow();
  const references = (t: Awaited<ReturnType<typeof translation>>) =>
    t.usage.find((n) => n.managedNsgId === zone.managedNsgId)?.asgsPerNsg;
  expect(references(await translation(1))).toBe(100);

  const changed = groups[100];
  if (!changed) throw new Error("Missing 101st ASG fixture");
  changed.members.push(member(100));
  await poll();
  const proposals = async () =>
    (
      await sql<{
        id: string;
        revision: number;
        facts: { id: string }[];
      }>`select s.id,s.revision,s.inventory_adopt->'facts' facts from change_set s join inventory_poll p on p.current_adopt=s.id
    where not s.discarded and not exists(select from version_commit c where c.set_id=s.id)`.execute(
        db,
      )
    ).rows;
  const [blocked] = await proposals();
  expect(blocked?.facts.map((f) => f.id)).toEqual([changed.id]);
  if (!blocked) throw new Error("Missing blocked Adopt");
  const reviews = async (cookies: Cookies) =>
    (await app.inject({ url: "/api/change-sets/reviews", cookies })).json<
      {
        id: string;
        canReview: boolean;
        canApprove: boolean;
        canClaim: boolean;
      }[]
    >();
  const inbox = async (cookies: Cookies, id: string) => {
    const response = await app.inject({ url: "/api/me/inbox", cookies });
    expect(response.statusCode, response.body).toBe(200);
    return response
      .json<{ id: string; kind: string }[]>()
      .filter((row) => row.id === id);
  };
  const path = "/api/change-sets/" + blocked.id;
  const preview = (cookies: Cookies) =>
    app.inject({
      url: path + "/previews/" + String(blocked.revision),
      cookies,
    });
  const claim = (id: string, cookies: Cookies) =>
    app.inject({
      url: "/api/instance/inventory-adopt/" + id + "/claim",
      method: "POST",
      headers: { origin },
      cookies,
    });
  const scoped = async (
    scope: string,
    role: "viewer" | "editor" = "editor",
  ) => {
    const id = randomUUID();
    await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},${scope},'user',${id},${role},'fixture')`.execute(
      db,
    );
    return session(id, false);
  };
  const editor = await scoped("zone:" + zone.id);
  await expect
    .poll(() => reviews(editor), { timeout: 10000 })
    .toContainEqual(
      expect.objectContaining({
        id: blocked.id,
        validationBlocked: true,
        canReview: true,
        canApprove: false,
        canClaim: false,
      }),
    );
  const artifact = (await preview(editor)).json<{
    artifact: { findings: unknown[] };
  }>().artifact;
  expect(artifact).toMatchObject({
    status: "blocked",
    reason: "validation",
  });
  expect(artifact.findings).toContainEqual(
    expect.objectContaining({
      code: "limit",
      severity: "error",
      managedNsgId: zone.managedNsgId,
      limit: "asgsPerNsg",
      count: 101,
      maximum: 100,
    }),
  );
  expect(await inbox(editor, blocked.id)).toEqual([]);
  expect(await inbox(admin, blocked.id)).toEqual([]);
  const viewer = await scoped("zone:" + zone.id, "viewer");
  expect(await reviews(viewer)).toEqual([]);
  expect((await preview(viewer)).statusCode).toBe(404);
  const other = await scoped("zone:peer");
  expect(await reviews(other)).toEqual([]);
  expect((await preview(other)).statusCode).toBe(404);
  const allSets = async (cookies: Cookies) => {
    const response = await app.inject({
      url: "/api/change-sets?all=true",
      cookies,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ token: string; all: { id: string }[] }>();
  };
  const managed = await allSets(admin);
  const blockedRow = {
    id: blocked.id,
    state: "submitted",
    takeOver: null,
    canDismiss: false,
  };
  expect(managed.all).toContainEqual(expect.objectContaining(blockedRow));
  expect((await allSets(editor)).all).toContainEqual(
    expect.objectContaining(blockedRow),
  );
  expect((await allSets(other)).all.map((row) => row.id)).not.toContain(
    blocked.id,
  );
  for (const [action, payload, expected] of [
    ["take-over", { token: managed.token }, 409],
    ["dismiss", { token: managed.token, reason: "No escalation" }, 409],
    ["dismiss-expiry", { reason: "Wrong producer" }, 404],
  ] as const) {
    const denied = await app.inject({
      method: "POST",
      url: path + "/" + action,
      headers: { origin },
      cookies: admin,
      payload,
    });
    expect(denied.statusCode, action + " " + denied.body).toBe(expected);
  }
  await restartServer("app", {});
  await poll();
  expect(await proposals()).toEqual([blocked]);
  expect((await preview(admin)).json<{ artifact: unknown }>().artifact).toEqual(
    artifact,
  );
  await submitPreparedExpiries(
    db,
    tenantId,
    options.checkPlannedPolicies,
    options.paths,
  );
  await publishApprovedExpiries(db, options, options.commitPrecheck);
  expect((await claim(blocked.id, admin)).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        url: path + "/decision",
        method: "POST",
        headers: { origin },
        cookies: admin,
        payload: { decision: "approve", revision: blocked.revision },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await sql<{ number: number }>`select number from version_commit`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ number: 1 }]);

  const fix = await edit(admin, "access", "Free an ASG reference", "edit", {
    ...rule,
    source: rule.source.slice(1),
  });
  const resolved = await post(app, admin, fix);
  expect(resolved.statusCode, resolved.body).toBe(201);
  expect(references(await translation(2))).toBe(99);
  await poll();
  const [ready] = await proposals();
  if (!ready) throw new Error("Missing resolved Adopt");
  expect(ready.id).not.toBe(blocked.id);
  expect(ready.facts.map((f) => f.id)).toEqual([changed.id]);
  expect(await reviews(admin)).not.toContainEqual(
    expect.objectContaining({ id: blocked.id }),
  );
  await expect
    .poll(
      async () => {
        await submitPreparedExpiries(
          db,
          tenantId,
          options.checkPlannedPolicies,
          options.paths,
        );
        return inbox(editor, ready.id);
      },
      { timeout: 10000 },
    )
    .toEqual([{ id: ready.id, kind: "inventoryAdopt", canTakeOver: true }]);
  expect(await inbox(other, ready.id)).toEqual([]);
  expect(await inbox(viewer, ready.id)).toEqual([]);
  const taken = await claim(ready.id, editor);
  expect(taken.statusCode, taken.body).toBe(200);
  expect(await inbox(editor, ready.id)).toEqual([
    { id: ready.id, revision: ready.revision, kind: "commit" },
  ]);
  const current = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: editor,
    })
  ).json<{ revision: number; token: string }>();
  const adopted = await post(app, editor, {
    setId: ready.id,
    revision: current.revision,
    token: current.token,
    description: "Adopt observed membership",
  });
  expect(adopted.statusCode, adopted.body).toBe(201);
  expect(await inbox(editor, ready.id)).toEqual([]);
  const published = await translation(3);
  expect(references(published)).toBe(100);
  expect(
    new Map(published.inventory.externalAsgs?.map((a) => [a.id, a])),
  ).toEqual(new Map(groups.map((a) => [a.id, a])));
  await poll();
  expect(await proposals()).toEqual([]);
}, 60_000);
