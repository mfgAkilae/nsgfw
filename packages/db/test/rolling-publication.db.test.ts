import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  databaseUrlForWorker,
  runRuleExpiry,
  type CommitRequest,
} from "@nsgfw/db";
import {
  app,
  db,
  post,
  session,
  origin,
  tenantId,
  edit,
} from "../../../apps/server/test/publication-fixture.js";

// Supply the built #80 worker to run the two-binary rollout check offline.
const previousWorker = process.env.NSGFW_PREVIOUS_COMMIT_WORKER;
function previousCommit(request: CommitRequest) {
  if (!previousWorker) throw new Error("Set NSGFW_PREVIOUS_COMMIT_WORKER");
  const worker = new Worker(previousWorker, {
    execArgv: [],
    workerData: {
      url: databaseUrlForWorker(db),
      actor: { id: "alpha", name: "Editor alpha" },
      request,
      settings: {
        tenantId,
        accessContact: "contact-one",
        publicOrigin: origin,
      },
    },
  });
  return new Promise<unknown>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      reject(new Error("Commit worker exited with " + String(code)));
    });
  });
}
async function publisher() {
  const owner = await session("alpha");
  const approval = await app.inject({
    cookies: owner,
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    payload: { level: "none" },
  });
  expect(approval.statusCode).toBe(204);
  return { owner, request: await edit(owner, "x", "Rule X", "create") };
}

it.runIf(previousWorker)(
  "lets the author-first publisher finish after the rebasing publisher yields policy and replay its receipt",
  async () => {
    const { owner, request } = await publisher();
    const waiting = async () =>
      (
        await sql<{ n: number }>`select count(*)::int n from pg_stat_activity
    where datname=current_database() and wait_event_type='Lock' and query like '%instance_commit_policy%for update%'`.execute(
          db,
        )
      ).rows[0]?.n;
    const requests = await db.transaction().execute(async (gate) => {
      await gate
        .selectFrom("instance_commit_policy")
        .select("singleton")
        .forUpdate()
        .executeTakeFirstOrThrow();
      const current = post(app, owner, request).then((r) => ({
        status: r.statusCode,
        body: r.json<unknown>(),
      }));
      await expect.poll(waiting, { interval: 20, timeout: 10000 }).toBe(1);
      const previous = previousCommit(request);
      await expect.poll(waiting, { interval: 20, timeout: 10000 }).toBe(2);
      return { previous, current };
    });
    expect(await requests.previous).toEqual({
      status: 201,
      body: { number: 1 },
    });
    expect(await requests.current).toEqual({
      status: 200,
      body: { number: 1 },
    });
    expect((await post(app, owner, request)).statusCode).toBe(200);
    expect(
      (
        await sql<{
          number: number;
        }>`select number from version_commit`.execute(db)
      ).rows,
    ).toEqual([{ number: 1 }]);
  },
  30000,
);

it.runIf(previousWorker)(
  "rolls back a preceding publisher that would leave an open set behind",
  async () => {
    const { owner, request } = await publisher();
    const other = await session("other");
    await edit(other, "y", "Rule Y", "create");
    await expect(previousCommit(request)).rejects.toThrow(
      "open Change sets rebased",
    );
    expect(
      (
        await sql<{
          number: number;
        }>`select number from version_commit`.execute(db)
      ).rows,
    ).toEqual([]);
    expect((await post(app, owner, request)).statusCode).toBe(201);
    expect((await post(app, owner, request)).statusCode).toBe(200);
  },
  20000,
);

it.runIf(previousWorker)(
  "keeps an unclaimed deny proposal intact when a previous replica publishes",
  async () => {
    const owner = await session("alpha");
    await app.inject({
      method: "PUT",
      url: "/api/instance/approval",
      headers: { origin },
      cookies: owner,
      payload: { level: "none" },
    });
    const seed = await edit(
      owner,
      "temporary-deny",
      "Temporary deny",
      "create",
      { expiryDate: "2099-03-15" },
    );
    expect((await post(app, owner, seed)).statusCode).toBe(201);
    await runRuleExpiry(db, { tenantId }, new Date("2099-03-16T00:00:00Z"));
    const pending = (
      await sql<{
        set_id: string;
      }>`select set_id from rule_expiry_action where tenant_id=${tenantId} and rule_id='temporary-deny'`.execute(
        db,
      )
    ).rows[0];
    if (!pending) throw Error("Missing prepared Change set");
    const request = await edit(owner, "other", "Independent", "create");
    expect(await previousCommit(request)).toEqual({
      status: 201,
      body: { number: 2 },
    });
    expect((await post(app, owner, request)).statusCode).toBe(200);
    expect(
      (
        await sql`select s.base_version,o.revision,o.value->>'enabled' as enabled from change_set s join rule_operation o on o.set_id=s.id where s.id=${pending.set_id}`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ base_version: 2, revision: 1, enabled: "false" }]);
    const claim = await app.inject({
      method: "POST",
      url: "/api/instance/rule-expiry/" + pending.set_id + "/claim",
      headers: { origin },
      cookies: owner,
    });
    expect(claim.statusCode, claim.body).toBe(200);
  },
  30000,
);
