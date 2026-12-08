import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { address } from "./publication-fixture.js";

// architecture.md: /readyz answers when the database is reachable. A query
// whose reply never arrives (a half-open connection after a network cut) ends
// with query_timeout. pg keeps that client busy and queues every later query
// behind the lost reply, so the pool must not hand it out again.
it("replaces a pooled connection whose query hit the read timeout", () => {
  const script = `
    import net from "node:net";
    import { openDatabase } from "./dist/index.js";
    import { sql } from "kysely";
    const target = new URL(process.env.DB_URL);
    const links = [];
    // A TCP relay whose open connections can go silent without a reset.
    const relay = net.createServer((client) => {
      const upstream = net.connect(Number(target.port || 5432), target.hostname);
      const link = { client, upstream, silent: false };
      links.push(link);
      client.on("data", (d) => { if (!link.silent) upstream.write(d); });
      upstream.on("data", (d) => { if (!link.silent) client.write(d); });
      client.on("error", () => undefined);
      upstream.on("error", () => undefined);
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    await new Promise((r) => relay.listen(0, "127.0.0.1", r));
    const url = new URL(process.env.DB_URL);
    url.hostname = "127.0.0.1";
    url.port = String(relay.address().port);
    const db = openDatabase(url.href, "runtime", { poolSize: 1 });
    await sql\`select 1\`.execute(db);
    for (const link of links) link.silent = true;
    try {
      await sql\`select 1\`.execute(db);
      console.log("first: answered");
    } catch (error) {
      console.log("first: " + error.message);
    }
    const later = [];
    for (let i = 0; i < 3; i++)
      later.push(await sql\`select 1\`.execute(db).then(() => "ok", (error) => error.message));
    console.log("later: " + JSON.stringify(later));
    await db.destroy();
    relay.close();
    for (const link of links) { link.client.destroy(); link.upstream.destroy(); }`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
      env: { ...process.env, DB_URL: address.href },
      encoding: "utf8",
      timeout: 40000,
    },
  );
  expect(child.stdout, child.stderr).toContain("first: Query read timeout");
  expect(child.stdout, child.stderr).toContain('later: ["ok","ok","ok"]');
}, 60000);
