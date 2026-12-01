// Usage: node member-setup.mjs pilot|full NICS [strict|destination-enforced]
//   [base|app-asgs] [SPOKES]
import assert from "node:assert/strict";
import { checkRecovery, migrate, openDatabase } from "@nsgfw/db";
import { tenantId } from "./estate.mjs";
import { seed } from "./member-estate.mjs";

const [profile, nics, posture = "strict", variant = "base", spokes = "0"] =
  process.argv.slice(2);
assert(["pilot", "full"].includes(profile));
assert(["strict", "destination-enforced"].includes(posture));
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
  await seed(
    db,
    profile === "full" ? 20000 : 204,
    Number(nics),
    posture,
    variant,
    Number(spokes),
  );
} finally {
  await db.destroy();
}
