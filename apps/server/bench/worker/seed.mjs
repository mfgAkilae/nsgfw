import assert from "node:assert/strict";
import { checkRecovery, openDatabase } from "@nsgfw/db";
import { environmentId, seed } from "../estate.mjs";
import {
  database,
  profile,
  recoveryProbe,
  resourceIds,
  subscription,
} from "./config.mjs";

assert.equal(process.env.DATABASE_URL, database);
const db = openDatabase(database, "migrate");
try {
  const migration = await db
    .selectFrom("kysely_migration")
    .select("name")
    .orderBy("name", "desc")
    .executeTakeFirstOrThrow();
  assert.equal(migration.name, "034-rule-folders");
  await checkRecovery(db, recoveryProbe);
  await seed(db, profile.zones, resourceIds);
  await db
    .insertInto("environment_member")
    .values({
      environment_id: environmentId,
      resource: subscription,
    })
    .execute();
  await db
    .updateTable("environment")
    .set({
      next_check_at: new Date(Date.now() + 86400000),
      drift_poll_minutes: 1440,
    })
    .where("id", "=", environmentId)
    .execute();
  const now = new Date();
  await db
    .insertInto("drift_check")
    .values({
      environment_id: environmentId,
      attempted_at: now,
      polled_through: now,
      reconciled_through: now,
      unavailable: false,
    })
    .execute();
  await db
    .insertInto("network_observation")
    .values({
      environment_id: environmentId,
      attempted_at: now,
      complete: false,
      next_read_at: new Date(Date.now() + 86400000),
    })
    .execute();
} finally {
  await db.destroy();
}
