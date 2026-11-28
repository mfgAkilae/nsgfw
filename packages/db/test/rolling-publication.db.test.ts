import { createRequire } from "node:module";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { expect, it, onTestFinished } from "vitest";
import { sql } from "kysely";
import {
  databaseUrlForWorker,
  runRuleExpiry,
  type CommitRequest,
} from "@nsgfw/db";
import { anyAddress, anyService } from "@nsgfw/model";
import {
  app,
  db,
  edit,
  options,
  origin,
  post,
  replica,
  restartServer,
  session,
  tenantId,
  zone,
  type Cookies,
} from "../../../apps/server/test/publication-fixture.js";

// The compiled preceding API loads its own Preview and Commit workers.
const previousWorker = process.env.NSGFW_PREVIOUS_COMMIT_WORKER;
async function previousApi() {
  if (!previousWorker) throw new Error("Set NSGFW_PREVIOUS_COMMIT_WORKER");
  const requirePrevious = createRequire(previousWorker);
  const { buildAppServer } = requirePrevious(
    "./http.js",
  ) as typeof import("../../../apps/server/src/http.js");
  const { openDatabase } = requirePrevious(
    "@nsgfw/db",
  ) as typeof import("@nsgfw/db");
  const previousDb = openDatabase(databaseUrlForWorker(db));
  const old = await buildAppServer(undefined, { ...options, db: previousDb });
  await old.ready();
  onTestFinished(async () => {
    await old.close();
    await previousDb.destroy();
  });
  return old;
}

async function readyRequest(
  server: typeof app,
  cookies: Cookies,
  description: string,
): Promise<CommitRequest> {
  const url = "/api/change-sets/current/preview";
  await expect
    .poll(
      async () =>
        (await server.inject({ url, cookies })).json<{
          summary: { status: string } | null;
        }>().summary?.status,
      { timeout: 15000 },
    )
    .toBe("ready");
  const { setId, revision, token } = (
    await server.inject({ url, cookies })
  ).json<CommitRequest>();
  return { setId, revision, token, description };
}
async function publisher() {
  const owner = await session("alpha");
  expect(
    (
      await app.inject({
        cookies: owner,
        url: "/api/instance/approval",
        method: "PUT",
        headers: { origin },
        payload: { level: "none" },
      })
    ).statusCode,
  ).toBe(204);
  return owner;
}

it.runIf(previousWorker)(
  "keeps an old Commit worker from publishing a reviewed draft and replays the new receipt",
  async () => {
    const owner = await publisher();
    const request = await edit(owner, "x", "Rule X", "create");
    const previous = await previousApi();
    const attempt = await post(previous, owner, request);
    expect(attempt.statusCode, attempt.body).toBe(409);
    expect(attempt.json()).toEqual({ reason: "previewChanged" });
    expect(
      await db.selectFrom("rule_base_version").select("number").execute(),
    ).toEqual([{ number: 0 }]);
    // Only the upgraded Preview worker may produce the new Review.
    await previous.close();
    const reviewed = await readyRequest(app, owner, request.description);
    expect(reviewed.revision).toBeGreaterThan(request.revision);
    expect((await post(app, owner, reviewed)).statusCode).toBe(201);
    const reader = await previousApi();
    expect((await post(reader, owner, reviewed)).statusCode).toBe(200);
    expect((await post(replica, owner, reviewed)).statusCode).toBe(200);
  },
  30000,
);

it.runIf(previousWorker)(
  "rejects an old native Preview and Commit at migration 017, then rebases both user and prepared deny drafts on the reviewed publication",
  async () => {
    const owner = await publisher();
    const other = await session("other");
    const seed = await edit(
      owner,
      "temporary-deny",
      "Temporary deny",
      "create",
      { expiryDate: "2099-03-15" },
    );
    expect((await post(app, owner, seed)).statusCode).toBe(201);
    await runRuleExpiry(
      db,
      { tenantId, paths: options.paths },
      new Date("2099-03-16T00:00:00Z"),
    );
    const action = (
      await sql<{
        set_id: string;
      }>`select set_id from rule_expiry_action where tenant_id=${tenantId} and rule_id='temporary-deny'`.execute(
        db,
      )
    ).rows[0];
    if (!action) throw new Error("Missing prepared deny draft");
    const pending = action.set_id;
    const independent = await edit(other, "private", "Private rule", "create");
    await Promise.all([app.close(), replica.close()]);
    const old = await previousApi();
    const workspace = (
      await old.inject({ url: "/api/rule-base", cookies: owner })
    ).json<{ token: string }>();
    const staged = await old.inject({
      method: "PUT",
      url: "/api/rules/other",
      cookies: owner,
      headers: { origin },
      payload: {
        token: workspace.token,
        verb: "create",
        rule: {
          id: "other",
          name: "Other",
          action: "deny",
          source: [zone.id],
          destination: [anyAddress.id],
          service: [anyService.id],
          owner: { kind: "user", id: "alpha" },
          enabled: true,
          ticketReference: "",
          comment: "",
        },
      },
    });
    expect(staged.statusCode, staged.body).toBe(200);
    const request = await readyRequest(old, owner, "Legacy publication");
    const rejected = await post(old, owner, request);
    expect(rejected.statusCode, rejected.body).toBe(500);
    // The HTTP API redacts database errors. Replay the same job through the old worker
    // to identify the database constraint that rolled back the transaction.
    if (!previousWorker) throw new Error("Missing preceding Commit worker");
    const worker = new Worker(previousWorker, {
      execArgv: [],
      workerData: {
        url: databaseUrlForWorker(db),
        actor: {
          id: "alpha",
          name: "Editor alpha",
          sessionHash: createHash("sha256")
            .update(owner["__Host-nsgfw-session"])
            .digest("base64url"),
        },
        request,
        settings: {
          tenantId,
          publicOrigin: origin,
          accessContact: options.accessContact,
        },
      },
    });
    await expect(once(worker, "message")).rejects.toThrow(
      "version_requires_tool_path_review",
    );
    expect(
      await db
        .selectFrom("rule_base_version")
        .select("number")
        .orderBy("number")
        .execute(),
    ).toEqual([{ number: 0 }, { number: 1 }]);
    expect(
      await db
        .selectFrom("change_set")
        .select("base_version")
        .where("id", "in", [independent.setId, pending])
        .execute(),
    ).toEqual([{ base_version: 1 }, { base_version: 1 }]);
    await old.close();
    await restartServer("app", {});
    await restartServer("replica", {});
    expect((await post(app, owner, request)).json()).toEqual({
      reason: "previewChanged",
    });
    const reviewed = await readyRequest(app, owner, request.description);
    expect((await post(replica, owner, reviewed)).statusCode).toBe(201);
    expect((await post(app, owner, reviewed)).statusCode).toBe(200);
    expect(
      await db
        .selectFrom("change_set")
        .select("base_version")
        .where("id", "in", [independent.setId, pending])
        .execute(),
    ).toEqual([{ base_version: 2 }, { base_version: 2 }]);
    const claim = await app.inject({
      method: "POST",
      url: "/api/instance/rule-expiry/" + pending + "/claim",
      headers: { origin },
      cookies: owner,
    });
    expect(claim.statusCode, claim.body).toBe(200);
  },
  35000,
);
