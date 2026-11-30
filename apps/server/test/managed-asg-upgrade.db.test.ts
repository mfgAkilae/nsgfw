import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { migrate, openDatabase } from "@nsgfw/db";
import { previousSplitRoleGrants } from "../../../scripts/split-role-grants.ts";
import {
  address,
  allowCommit,
  app,
  db,
  edit,
  envId,
  origin,
  post,
  previous039bModule,
  replica,
  restartServer,
  schema,
  session,
  tenantId,
  workspace,
  zone,
} from "./publication-fixture.js";

it.runIf(!!process.env.NSGFW_039B_ROOT)(
  "isolates scoped Workspace, Version and Conflict reads across a genuine 039b rolling upgrade",
  { meta: { from039b: true }, timeout: 90000 },
  async () => {
    const adminId = randomUUID(),
      scopedId = randomUUID(),
      viewerId = randomUUID();
    const admin = await session(adminId),
      scoped = await session(scopedId, false),
      viewer = await session(viewerId, false);
    await allowCommit(admin);
    const initial = await edit(
      admin,
      "legacy-control",
      "Legacy control",
      "create",
      { enabled: false },
    );
    const committed = await post(app, admin, initial);
    expect(committed.statusCode, committed.body).toBe(201);
    const ledger = async () =>
      (
        await sql<{
          name: string;
          timestamp: string;
        }>`select name,timestamp from kysely_migration order by name`.execute(
          db,
        )
      ).rows;
    const receipts = async () =>
      (await sql`select * from version_commit where number=1`.execute(db)).rows;
    const history = await ledger(),
      receipt = await receipts();
    expect(history.at(-1)?.name).toBe("039b-external-asg");
    await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values
    (${tenantId},${"zone:" + zone.id},'user',${scopedId},'editor','fixture'),
    (${tenantId},${"zone:" + zone.id},'user',${viewerId},'viewer','fixture')`.execute(
      db,
    );
    const oldDb = (await import(
      previous039bModule("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const oldApi = (await import(
      previous039bModule("apps/server/dist/http.js")
    )) as typeof import("../src/http.js");
    const apiRole = "api_" + schema,
      workerRole = "worker_" + schema;
    const roles = sql.join([sql.id(apiRole), sql.id(workerRole)]);
    await sql
      .raw(
        await previousSplitRoleGrants(previous039bModule, apiRole, workerRole),
      )
      .execute(db);
    const url = new URL(address);
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + apiRole,
    );
    const legacy = oldDb.openDatabase(url.href),
      current = openDatabase(url.href);
    try {
      await sql`grant usage on schema ${sql.id(schema)} to ${roles}`.execute(
        db,
      );
      // The installer applies these two psql drivers after the historical
      // table grants. Run their own role-safety checks for both serving roles.
      const sslMode = address.searchParams.get("sslmode");
      for (const [role, worker] of [
        [apiRole, false],
        [workerRole, true],
      ] as const) {
        const run = promisify(execFile);
        await run(
          "psql",
          [
            "-X",
            "-q",
            "-v",
            "ON_ERROR_STOP=1",
            "-v",
            "runtime_role=" + role,
            "-v",
            "bearer_api=" + String(!worker),
            "-v",
            "audit_worker=" + String(worker),
            "-v",
            "drift_worker=" + String(worker),
            "-f",
            fileURLToPath(
              previous039bModule("scripts/grant-audit-runtime.sql"),
            ),
            "-f",
            fileURLToPath(
              previous039bModule("scripts/grant-drift-runtime.sql"),
            ),
          ],
          {
            windowsHide: true,
            env: {
              ...process.env,
              PGHOST:
                address.searchParams.get("host") ||
                address.hostname ||
                process.env.PGHOST,
              PGPORT: address.port || "5432",
              PGDATABASE: decodeURIComponent(address.pathname.slice(1)),
              ...(address.username && {
                PGUSER: decodeURIComponent(address.username),
              }),
              ...(address.password && {
                PGPASSWORD: decodeURIComponent(address.password),
              }),
              PGOPTIONS: "-c search_path=" + schema,
              ...(sslMode && { PGSSLMODE: sslMode }),
            },
          },
        );
        const checks = await sql<{
          audit: boolean;
          bearer: boolean;
        }>`select audit_runtime_is_safe(${role}::name) as audit,
        audit_bearer_runtime_is_safe(${role}::name,${!worker}) as bearer`.execute(
          db,
        );
        expect(checks.rows).toEqual([{ audit: true, bearer: true }]);
      }
      await restartServer("replica", { db: legacy }, oldApi.buildAppServer);
      const read = (server: typeof app, path: string, cookies = viewer) =>
        server.inject({ url: path, cookies });
      const checkPublic = async (server: typeof app) => {
        const response = await read(server, "/api/rule-base");
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).toContain(zone.name);
        return response.body;
      };
      await checkPublic(replica);
      await migrate(db);
      expect((await ledger()).slice(0, -1)).toEqual(history);
      expect((await ledger()).at(-1)?.name).toBe("039c-managed-asg");
      expect(await receipts()).toEqual(receipt);
      await checkPublic(replica);
      await restartServer("app", { db: current });
      const selector = await app.inject({
        url: "/api/objects/workloads",
        cookies: viewer,
      });
      expect(selector.statusCode).toBe(403);
      // Synthetic retained pins need no provider. The normal REST publication
      // retains both configurations, their approval evidence and the PE-only job boundary.
      const endpoint = (name: string, subnetId: string, ip: string) => ({
        id: zone.managedNsgId.replace(
          /networksecuritygroups\/.+$/i,
          "privateendpoints/" + name,
        ),
        kind: "privateEndpoint",
        name,
        environmentId: envId,
        vnetId: zone.vnetId,
        addresses: [{ subnetId, address: ip }],
      });
      const visible = endpoint("visible-pe", zone.subnetId, "10.0.4.5");
      const hidden = endpoint(
        "hidden-pe",
        zone.subnetId + "-other",
        "10.0.7.7",
      );
      const object = {
        kind: "managedAsg",
        id: "mixed-pe",
        name: "Mixed endpoints",
        workloads: [visible, hidden],
      };
      const ours = await edit(admin, "control-two", "Control two", "create", {
        enabled: false,
      });
      await db.transaction().execute(async (trx) => {
        await sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb,value)
        values(${ours.setId},2,${object.id},${tenantId},${adminId},'addresses','create',${JSON.stringify(object)}::jsonb)`.execute(
          trx,
        );
        await sql`update change_set set revision=2 where id=${ours.setId}`.execute(
          trx,
        );
      });
      const next = await edit(admin, "control-two", "Control renamed", "edit", {
        enabled: false,
      });
      const artifact = await read(
        app,
        "/api/change-sets/" + next.setId + "/previews/" + String(next.revision),
        admin,
      );
      expect(artifact.statusCode, artifact.body).toBe(200);
      expect(artifact.json()).toMatchObject({
        artifact: {
          status: "ready",
          preview: {
            privateEndpoints: [
              { kind: "added", after: { member: { id: visible.id } } },
              { kind: "added", after: { member: { id: hidden.id } } },
            ],
          },
        },
      });
      const published = await post(app, admin, next);
      expect(published.statusCode, published.body).toBe(201);
      expect(
        (
          await sql`select from version_fact where kind='managedAsgHold'`.execute(
            db,
          )
        ).rows,
      ).toEqual([]);
      expect(await receipts()).toEqual(receipt);
      const legacyWorkspace = await checkPublic(replica);
      expect(legacyWorkspace).not.toContain(object.id);
      expect(legacyWorkspace).not.toContain(hidden.id);
      const modernWorkspace = await checkPublic(app);
      expect(modernWorkspace).toContain(visible.id);
      expect(modernWorkspace).not.toContain(hidden.id);
      expect((await read(app, "/api/rule-base", admin)).body).toContain(
        hidden.id,
      );
      for (const server of [app, replica]) {
        const diff = await read(server, "/api/versions/compare?from=1&to=2");
        expect(diff.statusCode, diff.body).toBe(200);
        expect(diff.body).not.toContain(hidden.id);
      }
      const legacyDiff = await read(
        replica,
        "/api/versions/compare?from=1&to=2",
        admin,
      );
      expect(legacyDiff.statusCode, legacyDiff.body).toBe(200);
      expect(
        legacyDiff
          .json<{ changes: { id: string }[] }>()
          .changes.filter(({ id }) => id === object.id),
      ).toEqual([
        {
          kind: "managedAddress",
          id: object.id,
          change: "added",
          after: { id: object.id },
        },
      ]);
      const legacyExport = await read(replica, "/api/versions/2/export", admin);
      expect(legacyExport.statusCode, legacyExport.body).toBe(200);
      expect(legacyExport.body).not.toContain(hidden.id);
      expect(
        legacyExport
          .json<{ objects: { id: string }[] }>()
          .objects.some(({ id }) => id === object.id),
      ).toBe(false);
      const modernExport = await read(app, "/api/versions/2/export", admin);
      expect(modernExport.statusCode, modernExport.body).toBe(200);
      expect(
        modernExport.json<{ objects: unknown[] }>().objects,
      ).toContainEqual(object);
      expect(
        (await read(app, "/api/versions/compare?from=1&to=2", admin)).body,
      ).toContain(hidden.id);
      for (const verb of ["delete", "edit"]) {
        const response = await app.inject({
          url: "/api/objects/addresses/" + object.id,
          method: verb === "delete" ? "DELETE" : "PUT",
          headers: { origin },
          cookies: scoped,
          payload: {
            token: (await workspace(scoped)).token,
            ...(verb === "edit" && {
              verb,
              object: { ...object, workloads: [visible.id] },
            }),
          },
        });
        expect(response.statusCode, response.body).toBe(403);
      }
      const pending = await edit(
        scoped,
        "scoped-control",
        "Scoped control",
        "create",
        { enabled: false },
      );
      await sql`insert into rebase_conflict(set_id,kind,entity_id,base_version,theirs_version,base,ours,theirs)
      values(${pending.setId},'object',${object.id},1,2,null,${JSON.stringify(object)}::jsonb,${JSON.stringify(object)}::jsonb),
            (${pending.setId},'object','public-control',1,2,null,'{"kind":"ip","id":"public-control","address":"10.1.1.1"}',null)`.execute(
        db,
      );
      for (const server of [app, replica]) {
        const conflicts = await read(
          server,
          "/api/change-sets/current/conflicts",
          scoped,
        );
        expect(conflicts.statusCode, conflicts.body).toBe(200);
        expect(conflicts.body).toContain("public-control");
        expect(conflicts.body).not.toContain(hidden.id);
      }
      const legacyWrite = () =>
        sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb)
      values(${pending.setId},2,${object.id},${tenantId},${scopedId},'addresses','delete')`.execute(
          legacy,
        );
      await expect(legacyWrite()).rejects.toThrow(
        "Managed Object requires a capable editor",
      );
      expect(await receipts()).toEqual(receipt);
    } finally {
      await Promise.all([app.close(), replica.close()]);
      await Promise.all([current.destroy(), legacy.destroy()]);
      await sql`drop owned by ${roles}; drop role ${roles}`.execute(db);
    }
  },
);
