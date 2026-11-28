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
    { ...base, zones: [zone, peer], addresses: [external, group], rules },
    pinned,
  );
  await db
    .insertInto("rule_base_value")
    .values(
      [
        { kind: "zone" as const, id: peer.id, value: JSON.stringify(peer) },
        ...[group, external].map((o) => ({
          kind: "address" as const,
          id: o.id,
          value: JSON.stringify(o),
        })),
        ...rules.map((r) => ({
          kind: "rule" as const,
          id: r.id,
          value: JSON.stringify(r),
        })),
      ].map((v) => ({ ...v, first_version: 0, end_version: null })),
    )
    .execute();
  await db
    .updateTable("legacy_version_translation")
    .set({
      inventory: JSON.stringify(pinned),
      nsgs: JSON.stringify(initial.nsgs),
      usage: JSON.stringify(initial.usage),
    })
    .where("version", "=", 0)
    .execute();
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
    .where("version", "=", 2)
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
