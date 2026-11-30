import type { openDatabase } from "../packages/db/dist/index.js";
import { publicationLock } from "../packages/db/dist/deployment-plan.js";

type FixtureDatabase = ReturnType<typeof openDatabase>;

// Isolated browser schemas share the database-wide Publication Lock.
export async function withFixturePublicationLock(
  db: FixtureDatabase,
  write: (transaction: FixtureDatabase) => Promise<unknown>,
) {
  await db.transaction().execute(async (transaction) => {
    await publicationLock.execute(transaction);
    await write(transaction);
  });
}
