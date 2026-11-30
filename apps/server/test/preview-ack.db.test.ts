/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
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
import {
  claimPreview,
  finishPreview,
  migrate,
  openDatabase,
  type PreviewClaim,
} from "@nsgfw/db";
import type { WorkerOptions } from "node:worker_threads";
import type { DraftPreview } from "@nsgfw/engine";
import { startPreviewPool } from "../src/preview-pool.js";

let firstAck: PromiseWithResolvers<() => void>;
let allowRenew: PromiseWithResolvers<undefined>;
let renewed: PromiseWithResolvers<boolean>;
let holdDispatch = false;
let crashWorker = false;
const dispatches: { thread: number; job: PreviewClaim }[] = [];
const terminations: number[] = [];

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
      }
      override postMessage(job: PreviewClaim) {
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
    renewPreview: async (...args: Parameters<typeof db.renewPreview>) => {
      await allowRenew.promise;
      const result = await db.renewPreview(...args);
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
  dispatches.length = terminations.length = 0;
  holdDispatch = crashWorker = false;
});
afterEach(async () => {
  allowRenew.resolve(undefined);
  await stop?.();
});
afterAll(async () => {
  await db.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
});

it("retains the publishing thread until its delayed Ack and reuses it for the next claim", async () => {
  const first = await enqueue();
  stop = startPreviewPool(db, [], 1);
  const ack = await firstAck.promise;
  expect(await receipt(first)).toHaveLength(1);
  const second = await enqueue();
  allowRenew.resolve(undefined);
  expect(await renewed.promise).toBe(false);
  await nextTurn();
  expect(terminations).toEqual([]);
  expect(dispatches).toHaveLength(1);
  ack();
  await expect.poll(() => receipt(second)).toHaveLength(1);
  expect(new Set(dispatches.map((d) => d.thread)).size).toBe(1);
  expect(dispatches.map((d) => d.job.set_id)).toEqual([first, second]);
}, 20000);

it("retires the stale thread even when the replica that stole its lease published the same revision", async () => {
  holdDispatch = true;
  const id = await enqueue();
  stop = startPreviewPool(db, [], 1);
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
  stop = startPreviewPool(db, [], 1);
  await expect.poll(() => receipt(id), { timeout: 10000 }).toHaveLength(1);
  expect(dispatches.map((d) => d.job.set_id)).toEqual([id, id]);
  expect(new Set(dispatches.map((d) => d.thread)).size).toBe(2);
  expect(new Set(dispatches.map((d) => d.job.claim)).size).toBe(2);
}, 15000);
