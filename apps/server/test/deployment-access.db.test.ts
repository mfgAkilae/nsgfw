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
  restartServer,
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
    await sql`grant select on instance_recovery,audit_entry,audit_stdout,auth_session,user_preferences,scope_assignment,access_scope,
       environment,inventory_zone_flag,arm_deployment,peer_write_confirmation,member_barrier_peer_state,version_commit,change_set,rule_base_value,version_fact,change_set_preview,preview_request to ${principal}`.execute(
      db,
    );
    await sql`grant select(environment_id,version,id,position,resource_id,kind,status,error,last_error,attempts,confirmed_at,dependencies,scopes,succeeded_at,due_at,retry_started_at,legacy_settle) on arm_resource_write to ${principal}`.execute(
      db,
    );
    await sql`grant select(id,environment_id,resource_id,actor_name,version,consumed,requested_at,scopes) on drift_overwrite to ${principal}`.execute(
      db,
    );
    await sql`grant select(environment_id,version,position,pull,status) on terraform_stage to ${principal}`.execute(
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
    for (const column of ["files", "write_ids"]) {
      await expect(
        sql`select ${sql.id(column)} from terraform_stage`.execute(serving),
      ).rejects.toMatchObject({ code: "42501" });
    }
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

it("reads Deployment Details as a scoped Service Principal and requires Editor for Retry", async () => {
  const { second } = await seedDeploymentView(
    db,
    tenantId,
    envId,
    zone.id,
    zone.vnetId,
  );
  const id = randomUUID();
  const token = "deployment-service-principal-fixture";
  const scope = "environment:" + envId;
  const grant = (role: "viewer" | "editor") =>
    sql`insert into scope_assignment (tenant_id,scope,kind,principal_id,role,assigned_by)
      values (${tenantId},${scope},'servicePrincipal',${id}::uuid,${role},'fixture')
      on conflict (tenant_id,scope,kind,principal_id) do update set role = excluded.role`.execute(
      db,
    );
  const queued = async () =>
    (
      await sql`select environment_id,version,write_ids from arm_deployment_retry`.execute(
        db,
      )
    ).rows;
  await grant("viewer");
  await restartServer("app", {
    verifyBearer: (value) => {
      if (value !== token) return Promise.reject(new Error("Unexpected token"));
      return Promise.resolve({
        id,
        tenantId,
        kind: "servicePrincipal",
        name: "Deployment fixture",
        instanceAdmin: false,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      });
    },
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const headers = { authorization: "Bearer " + token };
  const detail = "/api/deployments/" + envId + "/1";
  const retry = () =>
    fetch(url + detail + "/retry?writeId=subnet%3Aapp", {
      method: "POST",
      headers,
    });
  const own = await fetch(url + detail, { headers });
  expect(own.status).toBe(200);
  expect(await own.json()).toMatchObject({
    environmentId: envId,
    version: 1,
    canRetry: false,
    retryQueued: false,
  });
  expect(
    (await fetch(url + "/api/deployments/" + second + "/1", { headers }))
      .status,
  ).toBe(404);
  expect((await retry()).status).toBe(403);
  expect(await queued()).toEqual([]);

  await grant("editor");
  expect((await retry()).status).toBe(202);
  expect(await queued()).toEqual([
    { environment_id: envId, version: 1, write_ids: ["subnet:app"] },
  ]);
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
