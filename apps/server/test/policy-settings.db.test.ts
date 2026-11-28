import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { CommitRequest } from "@nsgfw/db";
import type { DraftPreview } from "@nsgfw/engine";
import {
  zone,
  db,
  app,
  replica,
  origin,
  session,
  workspace,
  allowCommit,
  post,
  addSecondZone,
  previousPublisher,
  readyPreview,
  type Cookies,
} from "./publication-fixture.js";

const settingsPath = "/api/zones/" + zone.id + "/settings";
const spacePath = "/api/instance/internal-address-space";
const putSetting = (
  url: string,
  cookies: Cookies,
  token: string,
  value: unknown,
) =>
  app.inject({
    url,
    method: "PUT",
    headers: { origin },
    cookies,
    payload: { token, value },
  });
const getSetting = async (url: string, cookies: Cookies) => {
  const res = await replica.inject({ url, cookies });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{
    token: string;
    value: unknown;
    committed: unknown;
    warnings?: unknown[];
  }>();
};
const reviewedSettings = async (cookies: Cookies) => {
  await readyPreview(cookies);
  return (
    await app.inject({ url: "/api/change-sets/current/preview", cookies })
  ).json<CommitRequest & { affectedZoneIds: string[] }>();
};

async function previewedNsgs(
  cookies: Cookies,
  draft: Pick<CommitRequest, "setId" | "revision">,
) {
  const response = await replica.inject({
    url:
      "/api/change-sets/" + draft.setId + "/previews/" + String(draft.revision),
    cookies,
  });
  expect(response.statusCode, response.body).toBe(200);
  const { artifact } = response.json<{ artifact: DraftPreview }>();
  if (artifact.status !== "ready")
    throw new Error("Missing ready settings Preview");
  return artifact.preview.nsgs;
}

it("saves repeated private Zone settings, warns precisely, and publishes the reviewed effects", async () => {
  const owner = await session("settings-author"),
    peer = await session("settings-peer");
  await addSecondZone("second", "destination-enforced");
  await allowCommit(owner);
  const original = await getSetting(settingsPath, owner);
  for (const prefix of ["10.0.0.11/32", "bad", "10.5.1.2/24"]) {
    const response = await putSetting(settingsPath, owner, original.token, {
      ...zone.settings,
      extraPrefixes: [prefix],
    });
    expect(response.statusCode, response.body).toBe(422);
  }
  expect((await workspace(owner)).changeSet).toBeNull();
  const settings = { ...zone.settings, egressPosture: "destination-enforced" };
  const save = await putSetting(settingsPath, owner, original.token, settings);
  expect(save.statusCode, save.body).toBe(200);
  const posture = await reviewedSettings(owner);
  expect(posture.affectedZoneIds).toEqual([zone.id]);
  const postureChanges = await previewedNsgs(owner, posture);
  expect(postureChanges.map((n) => n.managedNsgId)).toEqual([
    zone.managedNsgId,
  ]);
  expect(postureChanges[0]?.rules).toContainEqual(
    expect.objectContaining({
      kind: "added",
      after: expect.objectContaining({
        direction: "outbound",
        rule: expect.objectContaining({
          origin: expect.objectContaining({
            kind: "system",
            element: "egressAllow",
          }),
        }),
      }),
    }),
  );
  expect((await getSetting(settingsPath, peer)).value).toEqual(zone.settings);
  expect(
    (await putSetting(settingsPath, owner, original.token, settings))
      .statusCode,
  ).toBe(409);
  const complete = {
    ...settings,
    extraPrefixes: ["10.0.1.44/32", "203.0.113.0/24"],
    inheritedDefaults: {
      ...settings.inheritedDefaults,
      outboundToInternet: true,
    },
  };
  const edit = await putSetting(
    settingsPath,
    owner,
    save.json<{ token: string }>().token,
    complete,
  );
  expect(edit.json()).toMatchObject({
    committed: zone.settings,
    value: complete,
    warnings: [
      {
        kind: "subnet",
        prefix: "10.0.1.44/32",
        otherPrefix: "10.0.1.0/24",
        zone: "Second",
      },
    ],
  });
  expect((await getSetting(settingsPath, owner)).value).toEqual(complete);
  const otherPath = "/api/zones/second/settings";
  const other = await getSetting(otherPath, owner);
  expect(
    (
      await putSetting(otherPath, owner, other.token, {
        ...settings,
        extraPrefixes: ["203.0.113.0/24"],
      })
    ).statusCode,
  ).toBe(200);
  expect((await getSetting(settingsPath, owner)).warnings).toEqual([
    {
      kind: "subnet",
      prefix: "10.0.1.44/32",
      otherPrefix: "10.0.1.0/24",
      zone: "Second",
    },
    {
      kind: "shared",
      prefix: "203.0.113.0/24",
      otherPrefix: "203.0.113.0/24",
      zone: "Second",
    },
  ]);
  expect(await previewedNsgs(owner, posture)).toEqual(postureChanges);
  const draft = await reviewedSettings(owner);
  const publish = await post(replica, owner, {
    ...draft,
    description: "Edit Zone settings",
  });
  expect(publish.statusCode, publish.body).toBe(201);
  expect((await getSetting(settingsPath, peer)).committed).toEqual(complete);

  const stagedSpace = ["10.0.0.0/8", "fd00::/8"];
  const space = await getSetting(spacePath, owner);
  expect(
    (await putSetting(spacePath, owner, space.token, ["fd00::1/8"])).statusCode,
  ).toBe(422);
  expect(
    (await putSetting(spacePath, owner, space.token, stagedSpace)).statusCode,
  ).toBe(200);
  expect((await getSetting(spacePath, peer)).value).toEqual(space.committed);
  const vd = await reviewedSettings(owner);
  expect(vd.affectedZoneIds.sort()).toEqual([zone.id, "second"].sort());
  expect(
    (await previewedNsgs(owner, vd)).map((n) => n.managedNsgId).sort(),
  ).toEqual(["nsg-a", "nsg-b"]);
  expect(
    (
      await post(app, owner, {
        ...vd,
        description: "Edit Instance Internal address space",
      })
    ).statusCode,
  ).toBe(201);
  expect((await getSetting(spacePath, peer)).committed).toEqual(stagedSpace);
}, 20000);

it("keeps scoped settings and overlap warnings inside current Role grants and excludes strict Zones from Internal address space edits", async () => {
  const owner = await session("admin"),
    id = randomUUID(),
    scoped = await session(id, false);
  await addSecondZone("hidden", "destination-enforced");
  const grant = async (role: string, scope = "zone:" + zone.id) =>
    app.inject({
      url: "/api/access/assignments",
      cookies: owner,
      method: "PUT",
      headers: { origin },
      payload: {
        scope,
        principalId: id,
        kind: "user",
        role,
      },
    });
  expect((await grant("editor")).statusCode).toBe(204);
  const saved = await putSetting(
    settingsPath,
    scoped,
    (await getSetting(settingsPath, scoped)).token,
    { ...zone.settings, extraPrefixes: ["10.0.1.99/32"] },
  );
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).toMatchObject({ warnings: [] });
  expect(
    (
      await replica.inject({
        url: "/api/zones/hidden/settings",
        cookies: scoped,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (await replica.inject({ url: spacePath, cookies: scoped })).statusCode,
  ).toBe(403);
  expect((await grant("viewer")).statusCode).toBe(204);
  expect(
    (
      await putSetting(
        settingsPath,
        scoped,
        (await getSetting(settingsPath, scoped)).token,
        zone.settings,
      )
    ).statusCode,
  ).toBe(403);
  expect((await grant("viewer", "instance")).statusCode).toBe(204);
  expect((await grant("editor", "zone:hidden")).statusCode).toBe(204);
  expect(
    (
      await putSetting(
        settingsPath,
        scoped,
        (await getSetting(settingsPath, scoped)).token,
        zone.settings,
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await putSetting(
        spacePath,
        scoped,
        (await getSetting(spacePath, scoped)).token,
        ["10.0.0.0/8"],
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await putSetting(
        spacePath,
        owner,
        (await getSetting(spacePath, owner)).token,
        ["10.0.0.0/8"],
      )
    ).statusCode,
  ).toBe(200);
  expect((await reviewedSettings(owner)).affectedZoneIds).toEqual(["hidden"]);
});

it("rebases concurrent Internal address space edits and resolves the stored conflict through the normal Change set", async () => {
  const a = await session("space-first"),
    b = await session("space-second");
  await allowCommit(a);
  for (const [who, prefix] of [
    [a, "10.0.0.0/8"],
    [b, "192.168.0.0/16"],
  ] as const)
    expect(
      (
        await putSetting(
          spacePath,
          who,
          (await getSetting(spacePath, who)).token,
          [prefix],
        )
      ).statusCode,
    ).toBe(200);
  const first = await reviewedSettings(a);
  const competing = await workspace(b);
  if (!competing.changeSet) throw new Error("Missing competing Change set");
  const setId = competing.changeSet.id;
  // Earlier replicas applied the new head without recording a setting conflict.
  const legacy = previousPublisher(1, {
    ...first,
    description: "Previous publisher",
  });
  await expect(
    db.transaction().execute(async (trx) => {
      await trx.insertInto("rule_base_version").values({ number: 1 }).execute();
      await trx
        .$extendTables<{ version_commit: typeof legacy }>()
        .insertInto("version_commit")
        .values(legacy)
        .execute();
      await trx
        .updateTable("change_set")
        .set({ base_version: 1 })
        .where("id", "=", setId)
        .execute();
    }),
  ).rejects.toThrow("Rebase omitted an Internal address space conflict");
  expect(
    (await post(app, a, { ...first, description: "First space" })).statusCode,
  ).toBe(201);
  const report = (
    await app.inject({ url: "/api/change-sets/current/conflicts", cookies: b })
  ).json<{ token: string; revision: number; conflicts: { id: string }[] }>();
  expect(report.conflicts).toMatchObject([
    {
      kind: "setting",
      theirs: { prefixes: ["10.0.0.0/8"] },
      ours: { prefixes: ["192.168.0.0/16"] },
    },
  ]);
  expect((await putSetting(spacePath, b, report.token, [])).statusCode).toBe(
    409,
  );
  const [conflict] = report.conflicts;
  if (!conflict) throw new Error("Missing Internal address space conflict");
  expect(
    (
      await app.inject({
        url: "/api/change-sets/current/conflicts/" + conflict.id,
        method: "POST",
        cookies: b,
        headers: { origin },
        payload: {
          choice: "theirs",
          revision: report.revision,
          token: report.token,
        },
      })
    ).statusCode,
  ).toBe(204);
  expect((await getSetting(spacePath, b)).value).toEqual(["10.0.0.0/8"]);
});

it("requires a Rebase decision when two editors change different settings of the same Zone", async () => {
  const a = await session("posture"),
    b = await session("defaults");
  await allowCommit(a);
  const next = { ...zone.settings, egressPosture: "destination-enforced" };
  const theirs = await putSetting(
    settingsPath,
    a,
    (await getSetting(settingsPath, a)).token,
    next,
  );
  expect(theirs.statusCode).toBe(200);
  const own = {
    ...zone.settings,
    inheritedDefaults: {
      ...zone.settings.inheritedDefaults,
      outboundToInternet: true,
    },
  };
  expect(
    (
      await putSetting(
        settingsPath,
        b,
        (await getSetting(settingsPath, b)).token,
        own,
      )
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await post(app, a, {
        ...(await reviewedSettings(a)),
        description: "Change posture",
      })
    ).statusCode,
  ).toBe(201);
  const report = (
    await app.inject({ url: "/api/change-sets/current/conflicts", cookies: b })
  ).json<{ token: string; revision: number; conflicts: { id: string }[] }>();
  expect(report.conflicts).toMatchObject([
    {
      kind: "zone",
      entity_id: zone.id,
      ours: { settings: own },
      theirs: { settings: next },
    },
  ]);
  expect(
    (await putSetting(settingsPath, b, report.token, own)).json(),
  ).toMatchObject({ reason: "unresolvedConflicts" });
  const [conflict] = report.conflicts;
  if (!conflict) throw new Error("Missing Zone conflict");
  expect(
    (
      await app.inject({
        url: "/api/change-sets/current/conflicts/" + conflict.id,
        method: "POST",
        cookies: b,
        headers: { origin },
        payload: {
          token: report.token,
          revision: report.revision,
          choice: "theirs",
        },
      })
    ).statusCode,
  ).toBe(204);
  expect((await getSetting(settingsPath, b)).value).toEqual(next);
});
