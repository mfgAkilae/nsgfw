import type { openDatabase } from "../packages/db/dist/index.js";

type FixtureDatabase = ReturnType<typeof openDatabase>;

// Kysely reads tables in every visible schema when it checks the migration
// ledger. A DROP on another connection can invalidate names in that snapshot.
export async function withFixtureSchemaLock(
  db: FixtureDatabase,
  operation: "migrate" | "drop",
  run: (transaction: FixtureDatabase) => Promise<void>,
) {
  await db.transaction().execute(async (transaction) => {
    const lock =
      operation === "migrate"
        ? "pg_advisory_xact_lock_shared"
        : "pg_advisory_xact_lock";
    await transaction
      .selectNoFrom((eb) =>
        eb
          .fn(lock, [eb.fn("hashtext", [eb.val("nsgfw:e2e:fixture-schemas")])])
          .as("lock"),
      )
      .execute();
    await run(transaction);
  });
}
