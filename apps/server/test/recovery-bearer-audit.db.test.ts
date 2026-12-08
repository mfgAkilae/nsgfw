import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { checkRecovery } from "@nsgfw/db";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { db, replica, restartServer, tenantId } from "./publication-fixture.js";

// architecture.md "Sign-in and API access": "a denied action is audited";
// in Recovery mode the API refuses bearer tokens except InstanceAdmin.
// console.md "Reading and missing Roles": a refused action "is in the audit log".
it("audits a bearer request that Recovery mode refuses", async () => {
  await checkRecovery(db, { ...recoveryProbe, clientId: randomUUID() });
  const id = randomUUID();
  await sql`insert into scope_assignment
    (tenant_id, kind, principal_id, scope, role, assigned_by)
    values (${tenantId}, 'servicePrincipal', ${id}, 'instance', 'admin', ${randomUUID()})`.execute(
    db,
  );
  await restartServer("replica", {
    verifyBearer: (token) =>
      Promise.resolve({
        id,
        tenantId,
        instanceAdmin: token === "entra",
        kind: "servicePrincipal",
        name: "Fixture",
        expiresAt: Date.now() / 1000 + 3600,
      }),
  });
  const denied = async () =>
    (
      await sql<{
        action: string;
        subject: string;
      }>`select action, subject from audit_entry where "actorId"=${id} and kind='denied' order by id`.execute(
        db,
      )
    ).rows;

  // Control: a refused browser-only route for an Entra admin is audited.
  const control = await replica.inject({
    url: "/api/instance/recovery",
    method: "POST",
    payload: { reason: "manual" },
    headers: { authorization: "Bearer entra" },
  });
  expect(control.statusCode).toBe(403);
  expect(await denied()).toHaveLength(1);

  // A database admin without the Entra role tries to change the Tool paths.
  const refused = await replica.inject({
    url: "/api/instance/tool-paths",
    method: "PUT",
    payload: { dependencies: [] },
    headers: { authorization: "Bearer database" },
  });
  expect(refused.statusCode).toBe(403);
  expect(await denied()).toHaveLength(2);

  // The same principal reads the Rule base.
  const read = await replica.inject({
    url: "/api/rule-base",
    method: "GET",
    headers: { authorization: "Bearer database" },
  });
  expect(read.statusCode).toBe(403);
  expect((await denied()).map((e) => e.action)).toEqual([
    "attemptMutation",
    "setToolPaths",
    "apiAccessDenied",
  ]);
});
