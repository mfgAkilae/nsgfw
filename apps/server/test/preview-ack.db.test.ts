/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import {
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { claimPreview, finishPreview, migrate, openDatabase } from "@nsgfw/db";
import type { WorkerOptions } from "node:worker_threads";
import type { DraftPreview } from "@nsgfw/engine";
import { startPreviewPool } from "../src/preview-pool.js";
import { Publication, type PreviewJob } from "../src/preview-publication.js";

let firstAck: PromiseWithResolvers<() => void>;
let allowRenew: PromiseWithResolvers<undefined>;
let renewed: PromiseWithResolvers<boolean>;
let idleSlot: PromiseWithResolvers<undefined>;
let resumePoll: PromiseWithResolvers<undefined>;
let pauseAfterMiss = false;
let missed = false;
let holdDispatch = false;
let crashWorker = false;
const dispatches: { thread: number; job: PreviewJob }[] = [];
const terminations: number[] = [];
const exits: number[] = [];
const started: number[] = [];

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  availableParallelism: () => 2,
}));

vi.mock("node:worker_threads", async (original) => {
  const threads = await original<typeof import("node:worker_threads")>();
  return {
    ...threads,
    Worker: class extends threads.Worker {
      constructor(url: URL, options: WorkerOptions) {
        super(
          crashWorker
            ? new URL(
                "data:text/javascript,import {parentPort} from 'node:worker_threads';parentPort.once('message',()=>process.exit(7))",
              )
            : url,
          options,
        );
        crashWorker = false;
        const thread = this.threadId;
        started.push(thread);
        this.once("exit", () => exits.push(thread));
      }
      override postMessage(job: PreviewJob) {
        dispatches.push({ thread: this.threadId, job });
        if (!holdDispatch) super.postMessage(job);
      }
      override emit(event: string | symbol, ...args: unknown[]) {
        if (event === "message" && args[0] === dispatches[0]?.job.claim) {
          firstAck.resolve(() => super.emit(event, ...args));
          return true;
        }
        return super.emit(event, ...args);
      }
      override terminate() {
        terminations.push(this.threadId);
        return super.terminate();
      }
    },
  };
});
vi.mock("@nsgfw/db", async (original) => {
  const db = await original<typeof import("@nsgfw/db")>();
  return {
    ...db,
    claimPreview: async (...args: Parameters<typeof db.claimPreview>) => {
      const job = await db.claimPreview(...args);
      if (!job && pauseAfterMiss && missed) {
        // Slot two has polled after slot one processed its failed renew.
        // Hold this tick here while the real worker delivers its Ack.
        idleSlot.resolve(undefined);
        await resumePoll.promise;
      }
      return job;
    },
    renewPreview: async (...args: Parameters<typeof db.renewPreview>) => {
      await allowRenew.promise;
      const result = await db.renewPreview(...args);
      if (!result) missed = true;
      renewed.resolve(result);
      return result;
    },
  };
});

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL required");
const address = new URL(process.env.DATABASE_URL);
const root = openDatabase(address.href, "migrate");
const schema = "ack_" + randomUUID().replaceAll("-", "");
address.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(address.href);
let stop: ReturnType<typeof startPreviewPool> | undefined;
async function enqueue() {
  const id = randomUUID();
  await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision)
      values(${id},'test','editor',0,1)`.execute(db);
  await sql`update preview_request set due_at=now() where set_id=${id}`.execute(
    db,
  );
  return id;
}
async function receipt(id: string) {
  return (
    await sql`select set_id from change_set_preview where set_id=${id} and revision=1`.execute(
      db,
    )
  ).rows;
}
beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(db);
  await db
    .insertInto("user_preferences")
    .values({ tenant_id: "test", object_id: "editor" })
    .execute();
});
beforeEach(() => {
  firstAck = Promise.withResolvers<() => void>();
  allowRenew = Promise.withResolvers<undefined>();
  renewed = Promise.withResolvers<boolean>();
  idleSlot = Promise.withResolvers<undefined>();
  resumePoll = Promise.withResolvers<undefined>();
  dispatches.length = terminations.length = 0;
  exits.length = started.length = 0;
  pauseAfterMiss = missed = false;
  holdDispatch = crashWorker = false;
});
afterEach(async () => {
  allowRenew.resolve(undefined);
  resumePoll.resolve(undefined);
  await stop?.();
});
afterAll(async () => {
  await db.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
});

it("retains the publishing thread until its delayed Ack and reuses it for the next claim", async () => {
  pauseAfterMiss = true;
  const first = await enqueue();
  stop = startPreviewPool(db);
  const ack = await firstAck.promise;
  expect(await receipt(first)).toHaveLength(1);
  allowRenew.resolve(undefined);
  expect(await renewed.promise).toBe(false);
  await idleSlot.promise;
  const second = await enqueue();
  expect(terminations).toEqual([]);
  expect(dispatches).toHaveLength(1);
  ack();
  resumePoll.resolve(undefined);
  await expect.poll(() => receipt(second)).toHaveLength(1);
  expect(new Set(dispatches.map((d) => d.thread)).size).toBe(1);
  expect(dispatches.map((d) => d.job.set_id)).toEqual([first, second]);
}, 20000);

it("retires the stale thread even when the replica that stole its lease published the same revision", async () => {
  holdDispatch = true;
  const id = await enqueue();
  stop = startPreviewPool(db);
  await expect.poll(() => dispatches.length).toBe(1);
  await sql`update preview_request set claim_until=now() where set_id=${id}`.execute(
    db,
  );
  const stolen = await claimPreview(db);
  if (!stolen) throw new Error("Expected an expired claim");
  expect(stolen.set_id).toBe(id);
  const original = dispatches[0];
  assert(original);
  expect(stolen.claim).not.toBe(original.job.claim);
  const artifact: DraftPreview = {
    status: "blocked",
    reason: "invalidInputs",
    edits: [],
  };
  expect(await finishPreview(db, stolen, artifact)).toBe(true);
  expect(await finishPreview(db, original.job, artifact)).toBe(false);
  allowRenew.resolve(undefined);
  expect(await renewed.promise).toBe(false);
  await expect.poll(() => terminations).toEqual([original.thread]);
  expect(await receipt(id)).toHaveLength(1);
});

it("releases a crashed thread's claim and recovers on a fresh thread", async () => {
  crashWorker = true;
  allowRenew.resolve(undefined);
  const id = await enqueue();
  stop = startPreviewPool(db);
  await expect.poll(() => receipt(id), { timeout: 10000 }).toHaveLength(1);
  expect(dispatches.map((d) => d.job.set_id)).toEqual([id, id]);
  expect(new Set(dispatches.map((d) => d.thread)).size).toBe(2);
  expect(new Set(dispatches.map((d) => d.job.claim)).size).toBe(2);
}, 15000);

it("retires the original publisher when its fenced write loses and its Ack arrives after the missed renew", async () => {
  pauseAfterMiss = true;
  const id = await enqueue();
  const winningArtifact: DraftPreview = {
    status: "blocked",
    reason: "invalidInputs",
    edits: [],
  };
  await db.transaction().execute(async (winner) => {
    // The original worker can load and compute, but its finish needs FOR SHARE.
    await sql`select id from change_set where id=${id} for update`.execute(
      winner,
    );
    stop = startPreviewPool(db);
    await expect
      .poll(
        () => {
          const original = dispatches[0];
          return original && Atomics.load(original.job.publication, 0);
        },
        { timeout: 5000, interval: 10 },
      )
      .toBe(Publication.Pending);
    await sql`update preview_request set claim_until=now() where set_id=${id}`.execute(
      db,
    );
    const stolen = await claimPreview(db);
    assert(
      stolen &&
        stolen.set_id === id &&
        stolen.claim !== dispatches[0]?.job.claim,
    );
    allowRenew.resolve(undefined);
    expect(await renewed.promise).toBe(false);
    await idleSlot.promise;
    expect(await finishPreview(winner, stolen, winningArtifact)).toBe(true);
  });
  const original = dispatches[0];
  assert(original);
  const ack = await firstAck.promise;
  expect(Atomics.load(original.job.publication, 0)).toBe(Publication.Inactive);
  ack();
  const next = await enqueue();
  resumePoll.resolve(undefined);
  await expect.poll(() => receipt(next), { timeout: 6000 }).toHaveLength(1);
  expect(dispatches.map((d) => d.job.set_id)).toEqual([id, next]);
  expect(dispatches[1]?.thread).not.toBe(original.thread);
  expect(terminations).toContain(original.thread);
  expect(exits).toContain(original.thread);
  const stored = await sql<{
    result: DraftPreview;
  }>`select result from change_set_preview where set_id=${id} and revision=1`.execute(
    db,
  );
  expect(stored.rows).toEqual([{ result: winningArtifact }]);
}, 15000);

it("starts the configured threads up front and leaves none running after shutdown", async () => {
  allowRenew.resolve(undefined);
  const pool = startPreviewPool(db, [], { workers: 3, tenantId: "test" });
  stop = pool;
  expect(started).toHaveLength(3);
  const id = await enqueue();
  await expect.poll(() => receipt(id), { timeout: 10000 }).toHaveLength(1);
  expect(started).toHaveLength(3);
  await pool();
  await expect.poll(() => exits.length).toBe(3);
  expect([...exits].sort()).toEqual([...started].sort());
});
