import assert from "node:assert/strict";
import { checkRecovery, migrate, openDatabase } from "@nsgfw/db";
import { seed, requireLimits, tenantId } from "./estate.mjs";
// The isolated runner creates this database on a private, disposable tmpfs.
assert.equal(process.env.DATABASE_URL, "postgresql://postgres@db/previewload");
requireLimits();
assert(["pilot", "full"].includes(process.argv[2]));
const db = openDatabase(process.env.DATABASE_URL, "migrate");
try {
  await migrate(db);
  await checkRecovery(db, {
    tenantId,
    clientId: "fc75f57b-7db8-42cb-8a6e-000000000003",
    observe: async () => ({
      objectId: "fc75f57b-7db8-42cb-8a6e-000000000004",
      highest: 0,
    }),
  });
  await seed(db, process.argv[2] === "full" ? 20000 : 204);
} finally {
  await db.destroy();
}
