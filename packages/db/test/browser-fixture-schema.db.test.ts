import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { withFixtureSchemaLock } from "../../../e2e/fixture-schema.js";
import { openDatabase } from "../src/index.js";

it("keeps a sibling fixture schema visible throughout migration introspection", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for database tests.");
  const owner = openDatabase(url, "migrate");
  const bounded = new URL(url);
  bounded.searchParams.set(
    "options",
    [bounded.searchParams.get("options"), "-c lock_timeout=250ms"]
      .filter(Boolean)
      .join(" "),
  );
  const cleanup = openDatabase(bounded.href, "migrate");
  const sibling = "browser_test_" + randomUUID().replaceAll("-", "");
  const drop = () =>
    withFixtureSchemaLock(cleanup, "drop", (transaction) =>
      transaction.schema.dropSchema(sibling).cascade().execute(),
    );
  try {
    await owner.schema.createSchema(sibling).execute();
    await owner.schema
      .withSchema(sibling)
      .createTable("marker")
      .addColumn("id", "integer")
      .execute();
    await withFixtureSchemaLock(owner, "migrate", async () => {
      // Pin the same catalog snapshot that a single getTables query would
      // see, then force the sibling's normal cleanup into that window.
      await owner
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (snapshot) => {
          expect(await snapshot.introspection.getSchemas()).toContainEqual({
            name: sibling,
          });
          const [attempt] = await Promise.allSettled([drop()]);
          expect(await snapshot.introspection.getTables()).toContainEqual(
            expect.objectContaining({ schema: sibling, name: "marker" }),
          );
          expect(attempt).toMatchObject({
            status: "rejected",
            reason: { code: "55P03" },
          });
        });
    });
    await drop();
    expect(await owner.introspection.getSchemas()).not.toContainEqual({
      name: sibling,
    });
  } finally {
    try {
      await owner.schema.dropSchema(sibling).ifExists().cascade().execute();
    } finally {
      await Promise.all([owner.destroy(), cleanup.destroy()]);
    }
  }
});
