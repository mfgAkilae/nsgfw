import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { databaseUrlForWorker, type CommitRequest } from "@nsgfw/db";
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
