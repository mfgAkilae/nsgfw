import { auditTransaction, publishVersion } from "@nsgfw/db";
import {
  readToolPaths,
  reviewToolPaths,
} from "../../../packages/db/src/tool-paths.js";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { seedCoverage } from "../../../e2e/coverage-fixture.js";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  createTranslationSnapshot,
  versionWriteState,
  type DraftPreview,
} from "@nsgfw/engine";
import { anyService, type Rule } from "@nsgfw/model";
import type { ZoneOverview, ZoneRemovalProposal } from "@nsgfw/model/inventory";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  app,
  base,
  db,
  edit,
  envId,
  inventory,
  options,
  origin,
  post,
  readyPreview,
  session,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

it("a VNet Editor retires only the selected Zone through the current Change set", async () => {
  const owner = await session("setup"),
    id = randomUUID(),
    otherId = randomUUID();
  const editor = await session(id, false),
    other = await session(otherId, false);
  const peer = {
    ...zone,
    id: "peer",
    name: "Peer",
    subnetId: "subnet-b",
    managedNsgId: "nsg-b",
    prefixes: ["10.1.2.0/24"],
    vnetId: zone.vnetId + "-peer",
  };
  const group = {
    kind: "addressGroup" as const,
    id: "group",
    name: "Mixed",
    members: [zone.id, "external"],
  };
  const external = {
    kind: "ip" as const,
    id: "external",
    name: "External",
    address: "192.0.2.5",
  };
  const rule: Rule = {
    id: "direct",
    name: "Direct",
    source: [zone.id],
    destination: [zone.id],
    service: [anyService.id],
    action: "allow",
    enabled: true,
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "net" },
  };
  const rules = [
    rule,
    {
      ...rule,
      id: "keep",
      name: "Keep",
      source: [zone.id, external.id],
      destination: [external.id],
    },
    {
      ...rule,
      id: "indirect",
      name: "Indirect",
      source: [group.id],
      destination: [external.id],
    },
    {
      ...rule,
      id: "peer-only",
      name: "Peer only",
      source: [peer.id],
      destination: [peer.id],
    },
  ];
  const pinned = {
    ...inventory,
    applicationGatewayV2SubnetIds: [zone.subnetId],
    subnets: [
      {
        id: zone.subnetId,
        vnetId: zone.vnetId,
        prefixes: [...zone.prefixes, "2001:db8::/64"],
      },
      { id: peer.subnetId, vnetId: peer.vnetId, prefixes: peer.prefixes },
    ],
  };
  const initial = createTranslationSnapshot(
    {
      ...base,
      zones: [zone, peer],
      addresses: [external, group],
      rules: rules.toSorted((a, b) => a.id.localeCompare(b.id)),
    },
    pinned,
  );
  const fixtureVersion = 1;
  const seedSet = await db
    .insertInto("change_set")
    .values({
      tenant_id: tenantId,
      owner_id: "setup",
      base_version: 0,
      revision: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await auditTransaction(db, async (trx, record) => {
    const review = reviewToolPaths(
      seedSet.id,
      1,
      await readToolPaths(trx, tenantId),
      options.paths,
    );
    await publishVersion(
      trx,
      fixtureVersion,
      { id: "setup", name: "Setup" },
      {
        setId: seedSet.id,
        revision: 1,
        token: randomUUID(),
        description: "Retirement fixture",
      },
      ruleBaseValues(initial.base),
      translationValues(initial),
      review.reviewKey,
      initial,
      record,
    );
  });
  const deployed = versionWriteState(initial);
  for (const [kind, entries] of [
    ["nsg", deployed.nsgs],
    ["subnet", deployed.subnets],
  ] as const)
    for (const value of entries)
      await db
        .insertInto("deployed_state")
        .values({
          environment_id: envId,
          kind,
          resource_id:
            "subnetId" in value ? value.subnetId : value.managedNsgId,
          value: JSON.stringify(value),
        })
        .onConflict((oc) =>
          oc
            .columns(["environment_id", "kind", "resource_id"])
            .doUpdateSet({ value: JSON.stringify(value) }),
        )
        .execute();
  for (const [principalId, vnet] of [
    [id, zone.vnetId],
    [otherId, peer.vnetId],
  ] as const)
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/access/assignments",
          cookies: owner,
          headers: { origin },
          payload: {
            role: "editor",
            scope: "vnet:" + vnet,
            kind: "user",
            principalId,
          },
        })
      ).statusCode,
    ).toBe(204);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/instance/approval",
        cookies: owner,
        headers: { origin },
        payload: { level: "none" },
      })
    ).statusCode,
  ).toBe(204);
  const url = "/api/zones/" + zone.id + "/removal";
  const inspect = (cookies: Cookies) => app.inject({ url, cookies });
  const stage = (cookies: Cookies, token: string, removeReferences: boolean) =>
    app.inject({
      url,
      method: "POST",
      cookies,
      headers: { origin },
      payload: { token, removeReferences },
    });
  const list = async (cookies: Cookies) =>
    (await app.inject({ url: "/api/zones", cookies }))
      .json<ZoneOverview[]>()
      .flatMap((e) => e.subnets);
  const workspace = async (cookies: Cookies) =>
    (
      await app.inject({ url: "/api/rule-base", cookies })
    ).json<RuleWorkspace>();
  expect((await inspect(other)).statusCode).toBe(403);
  expect(
    (await stage(other, (await workspace(other)).token, true)).statusCode,
  ).toBe(403);
  expect((await workspace(other)).changeSet).toBeNull();
  const zoneGrant = {
    role: "viewer",
    kind: "user",
    scope: "zone:" + zone.id,
    principalId: otherId,
  };
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/access/assignments",
        cookies: owner,
        headers: { origin },
        payload: zoneGrant,
      })
    ).statusCode,
  ).toBe(204);
  expect(
    (await list(other)).find((s) => s.zoneId === zone.id),
  ).not.toHaveProperty("canRemove");
  expect((await inspect(other)).statusCode).toBe(403);
  const earlier = (await inspect(editor)).json<ZoneRemovalProposal>();
  const added = await edit(owner, "late", "Later reference", "create", {
    source: [zone.id],
    destination: [external.id],
    action: "allow",
  });
  expect((await post(app, owner, added)).statusCode).toBe(201);
  expect((await stage(editor, earlier.token, true)).statusCode).toBe(409);
  expect((await workspace(editor)).changeSet).toBeNull();
  const proposal = (await inspect(editor)).json<ZoneRemovalProposal>();
  expect(proposal.gateway).toBe(true);
  expect(proposal.rules).toEqual([
    { id: "direct", name: "Direct", deleted: true },
    { id: "indirect", name: "Indirect", deleted: false },
    { id: "keep", name: "Keep", deleted: false },
    { id: "late", name: "Later reference", deleted: true },
  ]);
  expect(proposal.groups).toEqual([{ id: "group", name: "Mixed" }]);
  expect((await stage(editor, proposal.token, false)).statusCode).toBe(422);
  expect((await workspace(editor)).changeSet).toBeNull();
  expect((await stage(editor, proposal.token, true)).statusCode).toBe(204);
  expect((await stage(editor, proposal.token, true)).statusCode).toBe(409);
  expect(await list(editor)).toMatchObject([
    { classification: "zone", zoneId: zone.id },
  ]);
  await readyPreview(editor);
  const draft = await workspace(editor);
  const set = draft.changeSet;
  if (!set) throw new Error("Missing removal Change set");
  const review = (
    await app.inject({
      cookies: editor,
      url: `/api/change-sets/${set.id}/previews/${String(set.revision)}`,
    })
  ).json<{ artifact: DraftPreview }>();
  expect(review).toMatchObject({
    artifact: {
      preview: { associations: [], affectedZoneIds: [zone.id] },
      plan: { writes: [{ kind: "updateNsg", resourceId: zone.managedNsgId }] },
    },
  });
  const commit = await post(app, editor, {
    setId: set.id,
    revision: set.revision,
    token: draft.token,
    description: "Retire Edge",
  });
  expect(commit.statusCode, commit.body).toBe(201);
  expect(await list(editor)).toMatchObject([
    {
      classification: "retired",
      managedNsgId: zone.managedNsgId,
      id: zone.subnetId,
    },
  ]);
  expect(await list(other)).toMatchObject([
    { classification: "zone", zoneId: peer.id },
  ]);
  expect(
    (
      await sql`select 1 from scope_assignment where tenant_id=${tenantId} and scope=${zoneGrant.scope}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  const latest = await workspace(owner);
  expect(latest.zones).toEqual([peer]);
  expect(latest.rules).toEqual([
    rules[2],
    { ...rules[1], source: [external.id] },
    rules[3],
  ]);
  expect(latest.objects).toContainEqual({ ...group, members: [external.id] });
  const { nsgs } = await db
    .selectFrom("version_translation")
    .select("nsgs")
    .where("version", "=", fixtureVersion + 2)
    .executeTakeFirstOrThrow();
  expect(nsgs.find((n) => n.zoneId === peer.id)).toEqual(
    initial.nsgs.find((n) => n.zoneId === peer.id),
  );
  const retired = nsgs.find((n) => n.zoneId === zone.id);
  if (!retired) throw new Error("Missing Retired NSG");
  expect(retired.retiredSubnet).toEqual(pinned.subnets[0]);
  expect(retired.outbound).toEqual([]);
  expect(retired.inbound.map((r) => r.name)).toEqual([
    "nsgfw-platform-lb",
    "nsgfw-platform-lb-v6",
    "nsgfw-denyall-in",
  ]);
}, 30000);

it("checks each retired Zone against its committed Environment after membership loss and role changes", async () => {
  const admin = await session("setup");
  const id = randomUUID(),
    editor = await session(id, false);
  const peerEnv = randomUUID();
  const peer = await seedCoverage(db, zone);
  await sql`insert into environment(id,name,tenant_id,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
      select ${peerEnv},'Peer',tenant_id,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at
      from environment where id=${envId}`.execute(db);
  await db
    .updateTable("rule_base_value")
    .set({ value: JSON.stringify({ ...peer, environmentId: peerEnv }) })
    .where("kind", "=", "zone")
    .where("id", "=", peer.id)
    .execute();
  await db
    .deleteFrom("environment_member")
    .where("environment_id", "=", envId)
    .execute();
  expect(
    (
      await sql`select key from access_scope where key in (${"zone:" + zone.id}, ${"zone:" + peer.id})`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  const assign = async (env: string, role: "admin" | "editor" | "viewer") => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/access/assignments",
      cookies: admin,
      headers: { origin },
      payload: {
        scope: "environment:" + env,
        role,
        principalId: id,
        kind: "user",
      },
    });
    expect(response.statusCode, response.body).toBe(204);
  };
  await db
    .updateTable("instance_commit_policy")
    .set({ approval_level: "none" })
    .execute();
  await assign(peerEnv, "editor");
  const inspect = (zoneId: string) =>
    app.inject({ url: "/api/zones/" + zoneId + "/removal", cookies: editor });
  expect((await inspect(zone.id)).statusCode).toBe(403);
  await assign(envId, "editor");
  const stage = async (zoneId: string, resolution?: "forget") => {
    const proposal = await inspect(zoneId);
    expect(proposal.statusCode, proposal.body).toBe(200);
    const removal = proposal.json<ZoneRemovalProposal>();
    if (zoneId === zone.id)
      expect(removal.flag?.reason).toBe("subscriptionLeft");
    return app.inject({
      url: "/api/zones/" + zoneId + "/removal",
      method: "POST",
      cookies: editor,
      headers: { origin },
      payload: {
        token: removal.token,
        removeReferences: true,
        ...(resolution && { resolution }),
      },
    });
  };
  expect((await stage(zone.id)).statusCode).toBe(409);
  expect((await stage(zone.id, "forget")).statusCode).toBe(403);
  await assign(envId, "admin");
  const forgotten = await stage(zone.id, "forget");
  expect(forgotten.statusCode, forgotten.body).toBe(204);
  const retired = await stage(peer.id);
  expect(retired.statusCode, retired.body).toBe(204);
  await readyPreview(editor);
  const current = async () =>
    (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: editor,
      })
    ).json<{
      setId: string;
      revision: number;
      token: string;
      affectedZoneIds: string[];
      missingEditorScopes: string[];
    }>();
  const preview = await current();
  expect(preview.affectedZoneIds.sort()).toEqual([zone.id, peer.id].sort());
  expect(preview.missingEditorScopes).toEqual([]);
  const request = {
    setId: preview.setId,
    revision: preview.revision,
    token: preview.token,
    description: "Forget the flagged Zone and retire its peer",
  };
  await assign(envId, "viewer");
  expect((await current()).missingEditorScopes).toEqual(["zone:" + zone.id]);
  expect((await post(app, editor, request)).json()).toEqual({
    reason: "editorRequired",
    scopes: ["zone:" + zone.id],
  });
  await assign(envId, "editor");
  expect((await post(app, editor, request)).json()).toEqual({
    reason: "inventoryFlagChanged",
  });
  await assign(envId, "admin");
  await assign(peerEnv, "viewer");
  expect((await current()).missingEditorScopes).toEqual(["zone:" + peer.id]);
  expect((await post(app, editor, request)).statusCode).toBe(403);
  await assign(peerEnv, "editor");
  const committed = await post(app, editor, request);
  expect(committed.statusCode, committed.body).toBe(201);
  const retained = await db
    .selectFrom("version_fact")
    .select("id")
    .where("kind", "=", "nsg")
    .where("end_version", "is", null)
    .where("id", "in", [zone.managedNsgId, peer.managedNsgId])
    .execute();
  expect(retained).toEqual([{ id: peer.managedNsgId }]);
  const grant = await app.inject({
    method: "DELETE",
    url: "/api/access/assignments",
    headers: { origin },
    cookies: admin,
    payload: { scope: "environment:" + envId, kind: "user", principalId: id },
  });
  expect(grant.statusCode).toBe(204);
  // The old observation still includes the forgotten subnet, its attachment,
  // NIC and private endpoint, even after the source loses coverage.
  const observation = await db
    .selectFrom("network_observation")
    .select("snapshot")
    .where("environment_id", "=", envId)
    .executeTakeFirstOrThrow();
  const snapshot = observation.snapshot;
  if (!snapshot) throw new Error("Missing observation");
  snapshot.naming = {
    subscriptions: {},
    resourceGroups: [],
    nsgIds: [zone.managedNsgId],
  };
  Object.assign(snapshot, {
    nsgs: [{ id: zone.managedNsgId, subnetIds: [zone.subnetId] }],
  });
  snapshot.privateEndpoints.push({
    id: "ep",
    subnetId: zone.subnetId,
    networkInterfaceIds: ["nic"],
  });
  snapshot.networkInterfaces.push({
    id: "nic",
    name: "NIC",
    ipForwarding: false,
    privateEndpointId: "ep",
    ipConfigurations: [{ subnetId: zone.subnetId, address: "10.0.0.5" }],
  });
  snapshot.privateEndpointSubnetIds.push(zone.subnetId);
  await db
    .updateTable("network_observation")
    .set({ snapshot: JSON.stringify(snapshot) })
    .where("environment_id", "=", envId)
    .execute();
  for (const url of [
    "/api/zones",
    "/api/environments/" + envId + "/inventory",
  ]) {
    const filtered = await app.inject({ url, cookies: editor });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.body).not.toContain(zone.subnetId);
    expect(filtered.body).not.toContain(zone.managedNsgId);
  }
  const guess = await app.inject({
    url:
      "/api/zones/onboarding?" +
      new URLSearchParams({
        environmentId: envId,
        subnetId: zone.subnetId,
      }).toString(),
    cookies: editor,
  });
  expect(guess.statusCode).toBe(404);
}, 30000);
