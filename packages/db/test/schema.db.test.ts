import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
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
