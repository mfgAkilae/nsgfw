import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  auditTransaction,
  createPreviewLoader,
  loadPreview,
  materializePreview,
  publishVersion,
} from "@nsgfw/db";
import {
  readToolPaths,
  reviewToolPaths,
} from "../../../packages/db/src/tool-paths.js";
import {
  computeDraftPreview,
  engineVersion,
  versionWriteState,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import {
  app,
  replica,
  db,
  edit,
  envId,
  options,
  origin,
  post,
  session,
  tenantId,
  vnetId,
} from "./publication-fixture.js";

it("includes the engine correction in the public Preview, Editor scopes, and Approval gate", async () => {
  const prior = JSON.parse(
    await readFile(
      new URL(
        "../../../packages/engine/test/fixtures/engine-1.1.1.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as TranslationSnapshot & { engineVersion: string };
  // Use the fixture Environment and VNet so both Zones are in its access tree.
  const snapshot = {
    ...prior,
    base: {
      ...prior.base,
      zones: prior.base.zones.map((z) => ({
        ...z,
        environmentId: envId,
        vnetId,
      })),
    },
    inventory: {
      ...prior.inventory,
      subnets: (prior.inventory.subnets ?? []).map((s) => ({ ...s, vnetId })),
      vnets: (prior.inventory.vnets ?? []).map((v) => ({ ...v, id: vnetId })),
    },
  };
  const admin = await session("publisher");
  const set = await db
    .insertInto("change_set")
    .values({
      tenant_id: tenantId,
      owner_id: "publisher",
      base_version: 0,
      revision: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await auditTransaction(db, async (trx, record) => {
    const review = reviewToolPaths(
      set.id,
      1,
      await readToolPaths(trx, tenantId),
      options.paths,
    );
    await publishVersion(
      trx,
      1,
      { id: "publisher", name: "Publisher" },
      {
        setId: set.id,
        revision: 1,
        token: randomUUID(),
        description: "Historical translation",
      },
      ruleBaseValues(snapshot.base),
      translationValues(snapshot),
      review.reviewKey,
      snapshot,
      record,
    );
    await sql`update version_commit set engine_version=${prior.engineVersion} where number=1`.execute(
      trx,
    );
  });
  const deployed = versionWriteState(snapshot);
  await db
    .deleteFrom("deployed_state")
    .where("environment_id", "=", envId)
    .execute();
  await db
    .insertInto("deployed_state")
    .values([
      ...deployed.nsgs.map((n) => ({
        environment_id: envId,
        kind: "nsg" as const,
        resource_id: n.managedNsgId,
        value: JSON.stringify(n),
      })),
      ...deployed.subnets.map((s) => ({
        environment_id: envId,
        kind: "subnet" as const,
        resource_id: s.subnetId,
        value: JSON.stringify(s),
      })),
    ])
    .execute();
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const put = (url: string, payload: Record<string, string>) =>
    app.inject({
      method: "PUT",
      url,
      headers: { origin },
      cookies: admin,
      payload,
    });
  const grant = (scope: string, role: string) =>
    put("/api/access/assignments", {
      scope,
      role,
      principalId: editorId,
      kind: "user",
    });
  expect((await grant("instance", "viewer")).statusCode).toBe(204);
  expect((await grant("zone:other", "editor")).statusCode).toBe(204);
  const draft = await edit(editor, "other-rule", "Other access", "create", {
    source: ["other"],
    destination: ["other"],
    action: "allow",
  });
  const loaded = await loadPreview(db, {
    set_id: draft.setId,
    revision: draft.revision,
  });
  expect(loaded?.stored?.engineVersion).toBe(prior.engineVersion);
  if (!loaded) throw new Error("Missing Preview source");
  const expected = computeDraftPreview(materializePreview(loaded));
  const loadFromWorker = createPreviewLoader(db);
  for (let attempt = 0; attempt < 2; attempt++) {
    const source = await loadFromWorker({
      set_id: draft.setId,
      revision: draft.revision,
    });
    if (!source) throw new Error("Missing Preview source");
    expect(computeDraftPreview(materializePreview(source))).toStrictEqual(
      expected,
    );
  }
  const retained = await replica.inject({
    url: `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}`,
    cookies: editor,
  });
  expect(retained.json()).toMatchObject({
    artifact: {
      status: "ready",
      preview: { affectedZoneIds: ["edge", "other"] },
      plan: { steps: [["nsg:nsg-a", "nsg:nsg-b"]] },
    },
  });
  const current = () =>
    replica.inject({
      url: "/api/change-sets/current/preview",
      cookies: editor,
    });
  expect((await current()).json()).toMatchObject({
    missingEditorScopes: [],
  });
  expect((await post(app, editor, draft)).json()).toMatchObject({
    reason: "approvalRequired",
  });
  expect(
    (await put("/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  expect((await current()).json()).toMatchObject({
    missingEditorScopes: ["zone:edge"],
  });
  const denied = await post(app, editor, draft);
  expect(denied.statusCode).toBe(403);
  expect(denied.json()).toEqual({
    reason: "editorRequired",
    scopes: ["zone:edge"],
  });
  expect((await grant("zone:edge", "editor")).statusCode).toBe(204);
  expect((await post(replica, editor, draft)).statusCode).toBe(201);
  const exported = await app.inject({
    url: "/api/versions/2/export",
    cookies: admin,
  });
  expect(exported.statusCode).toBe(200);
  const version = exported.json<{
    engine: string;
    generatedNsgs: TranslationSnapshot["nsgs"];
  }>();
  expect(version.engine).toBe(engineVersion);
  const nsg = version.generatedNsgs.find((n) => n.managedNsgId === "nsg-a");
  expect(
    nsg?.inbound.find(
      (r) => r.origin.kind === "rule" && r.origin.ruleId === "access",
    ),
  ).toMatchObject({ source: ["::c000:208"], priority: 971 });
}, 30000);
