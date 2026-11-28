import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openDatabase, migrate } from "../src/index.js";
import { publicationLock } from "../src/deployment-plan.js";
import { regionalWriteBudget } from "../src/write-budget.js";

it("shares reservations between overlapping lease holders while other subscription and region pairs retain their capacity", async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL required for the budget test.");
  const url = new URL(process.env.DATABASE_URL);
  const root = openDatabase(url.href, "migrate");
  const schema = "budget_" + randomUUID().replaceAll("-", "");
  url.searchParams.set("options", "-c search_path=" + schema);
  const db = openDatabase(url.href);
  try {
    await root.schema.createSchema(schema).execute();
    await migrate(db);
    const environmentId = randomUUID();
    const holders = [regionalWriteBudget(), regionalWriteBudget()] as const;
    const take = (worker: 0 | 1, subscription = "sub", region = "east") =>
      db.transaction().execute(async (trx) => {
        await publicationLock.execute(trx);
        const reservation = await holders[worker](trx, subscription, region, {
          environment: environmentId,
          id: randomUUID(),
          version: 1,
        });
        if (reservation.waitMs !== undefined) return reservation.waitMs;
        await reservation.close(trx, 0);
        return 0;
      });
    const budget = db.$extendTables<{
      arm_write_budget: { subscription: string; available_at: Date };
    }>();
    await budget
      .insertInto("arm_write_budget")
      .values(
        Array.from({ length: 497 }, (_, i) => ({
          subscription: "sub/east/" + String(i),
          available_at: new Date(Date.now() + 300000),
        })),
      )
      .execute();
    expect(await Promise.all([take(0), take(1)])).toEqual([0, 0]);
    const last = await Promise.all([take(0), take(1)]);
    expect(last.filter((ms) => ms === 0)).toHaveLength(1);
    expect(Math.max(...last)).toBeGreaterThan(290000);
    expect(await take(1, "sub", "west")).toBe(0);
    expect(await take(0, "other", "east")).toBe(0);
    // A mixed-version rollout cannot mix the old pacer with a full regional window.
    const old = await budget
      .insertInto("arm_write_budget")
      .values({ subscription: "sub", available_at: new Date() })
      .returningAll()
      .execute();
    expect(old).toEqual([]);
    await budget
      .insertInto("arm_write_budget")
      .values({ subscription: "legacy", available_at: new Date() })
      .execute();
    expect(await take(0, "legacy", "east")).toBeGreaterThan(290000);
  } finally {
    await db.destroy();
    await root.schema.dropSchema(schema).ifExists().cascade().execute();
    await root.destroy();
  }
});
