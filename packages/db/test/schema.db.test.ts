import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { hasRequiredSchema, migrate, openDatabase } from "../src/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for database tests.");

const schema = "test_" + randomUUID().replaceAll("-", "");
const owner = openDatabase(url, "migrate");
const scoped = new URL(url);
const options = [scoped.searchParams.get("options"), `-c search_path=${schema}`]
  .filter(Boolean)
  .join(" ");
scoped.searchParams.set("options", options);
const db = openDatabase(scoped.href, "migrate");
scoped.searchParams.set(
  "options",
  options + " -c default_transaction_read_only=on",
);
const reader = openDatabase(scoped.href);
let created = false;

beforeAll(async () => {
  await owner.schema.createSchema(schema).execute();
  created = true;
});
afterAll(async () => {
  try {
    await Promise.all([reader.destroy(), db.destroy()]);
    if (created) await owner.schema.dropSchema(schema).cascade().execute();
  } finally {
    await owner.destroy();
  }
});

it("recognizes only migrated schemas, preserves the Instance ID and accepts additive upgrades", async () => {
  expect(await hasRequiredSchema(reader)).toBe(false);
  await migrate(db);
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  expect(instance.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(await hasRequiredSchema(reader)).toBe(true);

  await migrate(db);
  expect(await db.selectFrom("nsgfw_instance").select("id").execute()).toEqual([
    instance,
  ]);

  await db
    .insertInto("kysely_migration")
    .values({
      name: "002-newer-release",
      timestamp: new Date().toISOString(),
    })
    .execute();
  expect(await hasRequiredSchema(reader)).toBe(true);
  await db
    .deleteFrom("kysely_migration")
    .where("name", "=", "001-instance")
    .execute();
  expect(await hasRequiredSchema(reader)).toBe(false);
});

// Going back to the previous image runs its migrate role against the ledger
// of the newer release. Compose and Terraform start nothing if that fails.
it("migrates nothing when a newer release already migrated the database", async () => {
  const newer = "999-newer-release";
  const ledger = () =>
    db
      .selectFrom("kysely_migration")
      .select(["name", "timestamp"])
      .orderBy("name")
      .execute();
  const rename = (from: string, to: string) =>
    db
      .updateTable("kysely_migration")
      .set({ name: to })
      .where("name", "=", from)
      .execute();
  await db.schema.dropSchema(schema).cascade().execute();
  await db.schema.createSchema(schema).execute();
  await migrate(db);
  const own = await ledger();
  const last = own.at(-1);
  if (!last) throw new Error("The ledger is empty.");
  await db
    .insertInto("kysely_migration")
    .values({ name: newer, timestamp: new Date().toISOString() })
    .execute();
  const before = await ledger();
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await migrate(db);
    expect(log.mock.calls).toEqual([[expect.stringContaining(newer)]]);
  } finally {
    log.mockRestore();
  }
  expect(await ledger()).toEqual(before);
  expect(await hasRequiredSchema(reader)).toBe(true);

  // A ledger that lacks or renames an own migration is no newer release.
  for (const [from, to] of [
    // The newest own migration ran under another name.
    [last.name, last.name + "-renamed"],
    // An unknown name sits between the own ones.
    [newer, "001-instance-renamed"],
  ] as const) {
    await rename(from, to);
    await expect(migrate(db)).rejects.toThrow(
      /^Database migration failed: corrupted migrations: .+ is missing$/,
    );
    await rename(to, from);
  }
  await db
    .deleteFrom("kysely_migration")
    .where("name", "=", last.name)
    .execute();
  await expect(migrate(db)).rejects.toThrow(newer);
  await db.insertInto("kysely_migration").values(last).execute();
  expect(await ledger()).toEqual(before);
}, 60000);

it("names the migration that failed and its cause", async () => {
  await db.schema.dropSchema(schema).cascade().execute();
  await db.schema.createSchema(schema).execute();
  await db.schema
    .createTable("nsgfw_instance")
    .addColumn("id", "text")
    .execute();
  await expect(migrate(db)).rejects.toThrow(
    'Database migration 001-instance failed: relation "nsgfw_instance" already exists',
  );
}, 60000);
