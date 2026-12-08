import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { address } from "./publication-fixture.js";

// architecture.md: a Deployment holds a lease with a heartbeat and another
// worker takes over when it expires (45 s). A holder whose network path
// vanishes without a reset leaves its session idle in transaction with the
// lease row lock. PostgreSQL must notice the dead peer before the lease ends,
// not after the kernel's two-hour keepalive default.
it("lets PostgreSQL drop a vanished runtime client before the Deployment lease expires", () => {
  const script = `
    import { openDatabase } from "./dist/index.js";
    import { sql } from "kysely";
    const db = openDatabase(process.env.DB_URL);
    const { rows: [row] } = await sql\`select current_setting('tcp_keepalives_idle')::int idle, current_setting('tcp_keepalives_interval')::int interval, current_setting('tcp_keepalives_count')::int count\`.execute(db);
    console.log("keepalive: " + JSON.stringify(row));
    await db.destroy();`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
      env: { ...process.env, DB_URL: address.href },
      encoding: "utf8",
      timeout: 20000,
    },
  );
  const line = /keepalive: (.*)/.exec(child.stdout)?.[1];
  expect(line, child.stderr).toBeDefined();
  const { idle, interval, count } = JSON.parse(line ?? "{}") as {
    idle: number;
    interval: number;
    count: number;
  };
  // Unset, PostgreSQL reports the operating system default (7200 + 75 × 9 s on Linux).
  expect(idle).toBeGreaterThan(0);
  expect(interval).toBeGreaterThan(0);
  expect(count).toBeGreaterThan(0);
  expect(idle + interval * count).toBeLessThan(45);
}, 30000);
