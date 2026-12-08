import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { address, envId, tenantId } from "./publication-fixture.js";

// pg-pool drops its error listener while a client is checked out. A FATAL
// from PostgreSQL between two queries of the lease connection (failover, a
// terminated session) must end the worker run, not the whole process.
it("ends a worker run, not the process, when PostgreSQL drops the lease connection while the worker waits on Azure", () => {
  const script = `
    import { openDatabase, withDeploymentLease } from "./dist/index.js";
    import { sql } from "kysely";
    const db = openDatabase(process.env.LEASE_URL);
    try {
      await withDeploymentLease(db, process.env.TENANT, process.env.ENV, async (conn) => {
        const { rows: [{ pid }] } = await sql\`select pg_backend_pid() pid\`.execute(conn);
        await sql\`select pg_terminate_backend(\${pid})\`.execute(db);
        await new Promise((r) => setTimeout(r, 300));
      });
    } catch (error) {
      console.log("run failed: " + error.message);
    }
    console.log("process survived");
    await db.destroy();`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
      env: {
        ...process.env,
        LEASE_URL: address.href,
        TENANT: tenantId,
        ENV: envId,
      },
      encoding: "utf8",
      timeout: 20000,
    },
  );
  expect(child.stderr).not.toContain("terminating connection");
  expect(child.stdout).toContain("process survived");
  expect(child.status).toBe(0);
}, 30000);
