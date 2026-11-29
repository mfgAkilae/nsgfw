import { openDatabase } from "@nsgfw/db";
import { buildAppServer } from "../dist/http.js";
import { tenantId } from "./estate.mjs";
const db = openDatabase(process.env.DATABASE_URL);
const app = await buildAppServer(process.env.BENCH_WEB_ROOT, {
  db,
  origin: "https://bench.invalid",
  tenantId,
  identityProvider: {},
  accessContact: "",
});
const url = await app.listen({
  host: process.send ? "127.0.0.1" : "0.0.0.0",
  port: process.send ? 0 : 8080,
});
process.send?.(url);
process.once(process.send ? "disconnect" : "SIGTERM", async () => {
  await app.close();
  await db.destroy();
  console.log(
    JSON.stringify({ phase: "api process", ...process.resourceUsage() }),
  );
});
