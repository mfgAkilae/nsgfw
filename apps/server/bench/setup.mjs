import assert from "node:assert/strict";
import { migrate, openDatabase } from "@nsgfw/db";
import { seed, requireLimits } from "./estate.mjs";
// The isolated runner creates this database on a private, disposable tmpfs.
assert.equal(process.env.DATABASE_URL, "postgresql://postgres@db/previewload");
requireLimits();
assert(["pilot", "full"].includes(process.argv[2]));
const db = openDatabase(process.env.DATABASE_URL, "migrate");
try {
  await migrate(db);
  await seed(db, process.argv[2] === "full" ? 20000 : 204);
} finally {
  await db.destroy();
}
