import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  claimPreview,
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
const tenant = randomUUID();

beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(owner);
  await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false,identity_pending=false`.execute(
    owner,
  );
});
afterAll(async () => {
  await Promise.all([fast, legacy, immediate, owner].map((db) => db.destroy()));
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
/** Writes a revision and reads how far ahead its Preview request is due. */
async function revise(db: Kysely<Database>, id: string, setting?: string) {
  return db.transaction().execute(async (trx) => {
    if (setting !== undefined)
      await sql`select set_config('nsgfw.preview_debounce_ms',${setting},true)`.execute(
        trx,
      );
    await sql`update change_set set revision=revision+1 where id=${id}`.execute(
      trx,
    );
    const { rows } = await sql<{
      ms: number;
      revision: number;
      claimed: boolean;
    }>`select (extract(epoch from due_at-clock_timestamp())*1000)::float8 as ms,
      revision, claim is not null as claimed
      from preview_request where set_id=${id}`.execute(trx);
    return rows;
  });
}

it("makes a revision due after the writing process's debounce and keeps 500 ms without a valid setting", async () => {
  const id = await changeSet(owner);
  const [quick] = await revise(fast, id);
  expect(quick?.ms).toBeGreaterThan(100);
  expect(quick?.ms).toBeLessThanOrEqual(150);
  const [old] = await revise(legacy, id);
  expect(old?.ms).toBeGreaterThan(450);
  expect(old?.ms).toBeLessThanOrEqual(500);
  const [now] = await revise(immediate, id);
  expect(now?.ms).toBeLessThanOrEqual(0);
  for (const setting of ["", "abc", "-5", "2001", "1.5", "99999"]) {
    const [fallback] = await revise(legacy, id, setting);
    expect(fallback?.ms, setting).toBeGreaterThan(450);
    expect(fallback?.ms, setting).toBeLessThanOrEqual(500);
  }
  const [limit] = await revise(legacy, id, "2000");
  expect(limit?.ms).toBeGreaterThan(1950);
  expect(() =>
    openDatabase(address.href, "runtime", { previewDebounceMs: -1 }),
  ).toThrow("Preview debounce");
});

it("coalesces an Editor's rapid edits within a short debounce into one claim of the newest revision", async () => {
  await owner.deleteFrom("preview_request").execute();
  const id = await changeSet(owner);
  const pending = await fast.transaction().execute(async (trx) => {
    await sql`update change_set set revision=revision+1 where id=${id}`.execute(
      trx,
    );
    await sql`update change_set set revision=revision+1 where id=${id}`.execute(
      trx,
    );
    // Not due yet: a worker polling now finds nothing to compute.
    expect(await claimPreview(trx)).toBeUndefined();
    const { rows } = await sql<{
      revision: number;
      ahead: number;
    }>`select revision,(extract(epoch from due_at-clock_timestamp())*1000)::float8 as ahead
      from preview_request where set_id=${id}`.execute(trx);
    return rows;
  });
  expect(pending).toHaveLength(1);
  expect(pending[0]?.revision).toBe(2);
  expect(pending[0]?.ahead).toBeGreaterThan(100);
  await expect
    .poll(() => claimPreview(fast), { timeout: 2000, interval: 20 })
    .toMatchObject({ set_id: id, revision: 2 });
  expect(await claimPreview(fast)).toBeUndefined();
  // A later edit replaces the claimed request, so the claim cannot publish.
  const [replaced] = await revise(fast, id);
  expect(replaced).toMatchObject({ revision: 3, claimed: false });
});
