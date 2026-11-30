import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { DraftPreview } from "@nsgfw/engine";
import {
  claimPreview,
  finishPreview,
  migrate,
  openDatabase,
  type Database,
} from "../src/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Missing test database");
const schema = "preview_debounce_" + randomUUID().replaceAll("-", "");
const address = new URL(url);
address.searchParams.set("options", "-c search_path=" + schema);
const root = openDatabase(url, "migrate");
const owner = openDatabase(address.href, "migrate");
// One replica configured with NSGFW_PREVIEW_DEBOUNCE_MS, one that predates it.
const fast = openDatabase(address.href, "runtime", { previewDebounceMs: 150 });
const legacy = openDatabase(address.href);
const immediate = openDatabase(address.href, "runtime", {
  previewDebounceMs: 0,
});
const slow = openDatabase(address.href, "runtime", {
  previewDebounceMs: 2000,
});
const tenant = randomUUID();

beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(owner);
  await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false,identity_pending=false`.execute(
    owner,
  );
});
afterAll(async () => {
  await Promise.all(
    [fast, legacy, immediate, slow, owner].map((db) => db.destroy()),
  );
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
});

async function changeSet(db: Kysely<Database>) {
  const author = randomUUID();
  await db
    .insertInto("user_preferences")
    .values({ tenant_id: tenant, object_id: author })
    .execute();
  const { id } = await db
    .insertInto("change_set")
    .values({ tenant_id: tenant, owner_id: author, base_version: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}
/** Writes revisions and reads how far ahead their Preview request is due,
 * measured after the last write (`ms`) and before it (`since`). The debounce
 * lies between both, however long the write took. */
async function revise(
  db: Kysely<Database>,
  id: string,
  setting?: string,
  writes = 1,
) {
  return db.transaction().execute(async (trx) => {
    if (setting !== undefined)
      await sql`select set_config('nsgfw.preview_debounce_ms',${setting},true)`.execute(
        trx,
      );
    let start: string | undefined;
    for (let i = 0; i < writes; i++) {
      const {
        rows: [stamp],
      } = await sql<{
        at: string;
      }>`select clock_timestamp()::text as at`.execute(trx);
      start = stamp?.at;
      await sql`update change_set set revision=revision+1 where id=${id}`.execute(
        trx,
      );
    }
    const { rows } = await sql<{
      ms: number;
      since: number;
      revision: number;
      claimed: boolean;
    }>`select (extract(epoch from due_at-clock_timestamp())*1000)::float8 as ms,
      (extract(epoch from due_at-${start}::timestamptz)*1000)::float8 as since,
      revision, claim is not null as claimed
      from preview_request where set_id=${id}`.execute(trx);
    return rows;
  });
}
/** Timestamps are exact to the microsecond, so a slow database widens the
 * measured window around the debounce but cannot move it past either end. */
function expectDebounce(
  due: { ms: number; since: number } | undefined,
  debounce: number,
  label?: string,
) {
  expect(due?.ms, label).toBeLessThanOrEqual(debounce + 0.01);
  expect(due?.since, label).toBeGreaterThanOrEqual(debounce - 0.01);
}

it("makes a revision due after the writing process's debounce and keeps 500 ms without a valid setting", async () => {
  const id = await changeSet(owner);
  const [quick] = await revise(fast, id);
  expectDebounce(quick, 150);
  const [old] = await revise(legacy, id);
  expectDebounce(old, 500);
  const [now] = await revise(immediate, id);
  expectDebounce(now, 0);
  for (const setting of ["", "abc", "-5", "2001", "1.5", "99999"]) {
    const [fallback] = await revise(legacy, id, setting);
    expectDebounce(fallback, 500, setting);
  }
  const [limit] = await revise(legacy, id, "2000");
  expectDebounce(limit, 2000);
  expect(() =>
    openDatabase(address.href, "runtime", { previewDebounceMs: -1 }),
  ).toThrow("Preview debounce");
});

it("coalesces an Editor's rapid edits within a short debounce into one claim of the newest revision", async () => {
  await sql`delete from preview_request`.execute(owner);
  const id = await changeSet(owner);
  const pending = await revise(fast, id, undefined, 2);
  expect(pending).toHaveLength(1);
  expect(pending[0]?.revision).toBe(2);
  expectDebounce(pending[0], 150);
  await expect
    .poll(() => claimPreview(fast), { timeout: 2000, interval: 20 })
    .toMatchObject({ set_id: id, revision: 2 });
  expect(await claimPreview(fast)).toBeUndefined();
  // A later edit replaces the claimed request, so the claim cannot publish.
  const [replaced] = await revise(fast, id);
  expect(replaced).toMatchObject({ revision: 3, claimed: false });
});

it("coalesces separately committed edits within the debounce, and a claim of a replaced revision cannot publish", async () => {
  await sql`delete from preview_request`.execute(owner);
  const id = await changeSet(owner);
  const [first] = await revise(slow, id);
  expect(first?.revision).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const [second] = await revise(slow, id);
  expect(second).toMatchObject({ revision: 2, claimed: false });
  expectDebounce(second, 2000);
  // Wait until the first revision would have been due. The second one is
  // still ahead, so a worker finds nothing to compute.
  const early = await owner.transaction().execute(async (trx) => {
    await sql`select pg_sleep(greatest(0,extract(epoch from due_at-clock_timestamp())-0.9))
      from preview_request where set_id=${id}`.execute(trx);
    const claim = await claimPreview(trx);
    const { rows } = await sql<{
      due: boolean;
    }>`select due_at<=clock_timestamp() as due from preview_request
      where set_id=${id}`.execute(trx);
    return { claim, due: rows[0]?.due };
  });
  if (!early.due) expect(early.claim).toBeUndefined();
  const claims: NonNullable<Awaited<ReturnType<typeof claimPreview>>>[] = [];
  await expect
    .poll(
      async () => {
        const claim = await claimPreview(slow);
        if (claim) claims.push(claim);
        return claims[0];
      },
      { timeout: 4000, interval: 20 },
    )
    .toMatchObject({ set_id: id, revision: 2 });
  const [claimed] = claims;
  if (!claimed) throw new Error("Missing claim");
  const [third] = await revise(slow, id);
  expect(third).toMatchObject({ revision: 3, claimed: false });
  const artifact: DraftPreview = {
    status: "blocked",
    reason: "invalidInputs",
    edits: [],
  };
  expect(await finishPreview(owner, claimed, artifact)).toBe(false);
  expect(await claimPreview(owner)).toBeUndefined();
}, 15000);
