import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { openDatabase } from "@nsgfw/db";
import { buildAppServer } from "../src/http.js";
import { seedDeploymentView } from "../../../packages/db/test/deployment-view-fixture.js";
import {
  address,
  app,
  db,
  envId,
  options,
  origin,
  schema,
  session,
  tenantId,
  zone,
} from "./publication-fixture.js";

it("reads and retries a partial Deployment using only the serving role's public columns", async () => {
  await seedDeploymentView(db, tenantId, envId, zone.id, zone.vnetId);
  const role = "deployment_api_" + randomUUID().replaceAll("-", "");
  const principal = sql.id(role);
  const connection = new URL(address);
  connection.searchParams.set(
    "options",
    "-c search_path=" + schema + " -c role=" + role,
  );
  const serving = openDatabase(connection.href);
  const runtime = await buildAppServer(undefined, { ...options, db: serving });
  const cookies = await session(randomUUID());
  try {
    await sql`create role ${principal}`.execute(db);
    await sql`grant ${principal} to current_user`.execute(db);
    await sql`grant usage on schema ${sql.id(schema)} to ${principal}`.execute(
      db,
    );
    await sql`grant select on audit_entry,audit_stdout,auth_session,user_preferences,scope_assignment,access_scope,
       environment,arm_deployment,version_commit,change_set,rule_base_value,version_fact,change_set_preview,preview_request to ${principal}`.execute(
      db,
    );
    await sql`grant select(environment_id,version,id,position,resource_id,kind,status,error,last_error,attempts,confirmed_at,dependencies,scopes) on arm_resource_write to ${principal}`.execute(
      db,
    );
    await sql`grant select,insert on arm_deployment_retry to ${principal}`.execute(
      db,
    );
    await sql`grant insert on audit_entry to ${principal}`.execute(db);
    await sql`grant update(idle_until) on auth_session to ${principal}`.execute(
      db,
    );
    await sql`grant update(delivered) on audit_stdout to ${principal}`.execute(
      db,
    );
    await expect(
      sql`select target,operation from arm_resource_write`.execute(serving),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      sql`update arm_resource_write set status='confirmed'`.execute(serving),
    ).rejects.toMatchObject({ code: "42501" });
    const detail = "/api/deployments/" + envId + "/1";
    const url = await runtime.listen({ host: "127.0.0.1", port: 0 });
    const headers = {
      cookie: "__Host-nsgfw-session=" + cookies["__Host-nsgfw-session"],
      origin,
    };
    const read = async () => {
      const response = await fetch(url + detail, { headers });
      expect(response.status).toBe(200);
      return response.json() as Promise<unknown>;
    };
    expect(await read()).toMatchObject({
      canRetry: true,
      retryQueued: false,
      confirmedWrites: 1,
      writes: [
        { canRetry: false },
        { canRetry: true, lastError: "ARM HTTP 403" },
      ],
    });
    const retry = () =>
      fetch(url + detail + "/retry?writeId=subnet%3Aapp", {
        method: "POST",
        headers,
      });
    expect((await retry()).status).toBe(202);
    expect((await retry()).status).toBe(409);
    expect(await read()).toMatchObject({ canRetry: false, retryQueued: true });
  } finally {
    await runtime.close();
    await serving.destroy();
    await sql`drop owned by ${principal}`.execute(db);
    await sql`drop role ${principal}`.execute(db);
  }
});

it("applies a committed Viewer revocation before returning Deployment data or Version badges", async () => {
  await seedDeploymentView(db, tenantId, envId, zone.id, zone.vnetId);
  const id = randomUUID();
  const cookies = await session(id, false);
  const scope = "environment:" + envId;
  for (const url of [
    "/api/deployments/overview",
    "/api/deployments",
    "/api/deployments/" + envId + "/1",
    "/api/versions",
  ]) {
    await sql`insert into scope_assignment(tenant_id, scope, kind, principal_id, role, assigned_by)
      values (${tenantId}, ${scope}, 'user', ${id}, 'viewer', 'fixture')`.execute(
      db,
    );
    expect((await app.inject({ method: "GET", url, cookies })).statusCode).toBe(
      200,
    );

    const { response } = await db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(1314080582, 66)`.execute(trx);
      await sql`delete from scope_assignment where tenant_id=${tenantId} and principal_id=${id} and scope=${scope}`.execute(
        trx,
      );
      const response = app
        .inject({ method: "GET", url, cookies })
        .then((reply) => reply.statusCode);
      await expect
        .poll(
          async () => {
            const { rows } = await sql<{ waiting: boolean }>`select exists(
          select from pg_locks where locktype='advisory' and not granted
            and database=(select oid from pg_database where datname=current_database())
            and classid=1314080582 and objid=66) as waiting`.execute(trx);
            return rows[0]?.waiting;
          },
          { interval: 10, timeout: 2000 },
        )
        .toBe(true);
      return { response };
    });
    expect(await response).toBe(403);
  }
});
