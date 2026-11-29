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
app.addHook("onError", async (request, _reply, error) => {
  const known = /timeout exceeded when trying to connect|canceling statement due to statement timeout|deadlock detected|Query read timeout/i;
  console.error(JSON.stringify({
    diagnostic: "preview-repro",
    method: request.method,
    route: request.routeOptions.url,
    code: error.code,
    signal: error.message.match(known)?.[0],
    stack: error.stack?.split("\n").slice(1, 7),
  }));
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
