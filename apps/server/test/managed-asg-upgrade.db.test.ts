import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  migrate,
  openDatabase,
  setupStatus,
  environmentCatalog,
} from "@nsgfw/db";
import { refreshDuePermissions } from "../src/environment-service.js";
import { pendingManagedAsgMembers } from "../../../packages/db/src/deployment-managed-asg.js";
import { withDeploymentLease } from "../../../packages/db/src/deployment-lease.js";
import { prepareDeployment } from "../../../packages/db/src/deployment-plan.js";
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
  subscriptionId,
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
    // 040b adds terraform_close_only with its default to existing receipts.
    const receipts = async () =>
      (
        await sql`select to_jsonb(c) - 'terraform_close_only' as receipt
          from version_commit c where number=1`.execute(db)
      ).rows;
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
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + workerRole,
    );
    const legacyWorker = oldDb.openDatabase(url.href),
      currentWorker = openDatabase(url.href);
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
      await sql`alter table rebase_conflict enable row level security;
        create policy operator_conflict_filter on rebase_conflict using(entity_id<>'site-hidden')`.execute(
        db,
      );
      await migrate(db);
      const upgraded = await ledger();
      expect(upgraded.slice(0, history.length)).toEqual(history);
      expect(upgraded.slice(history.length).map(({ name }) => name)).toEqual([
        "039c-managed-asg",
        "040-terraform-github",
        "040b-terraform-settings",
        "040c-terraform-bootstrap",
        "040d-terraform-publication-grants",
        "041-alert-notifications",
        "042-asg-member-steps",
        "043-precheck-waivers",
        "044-terraform-drift",
        "045-terraform-azure-devops",
        "046-asg-auto-adopt",
        "047-asg-membership-drift",
        "048-preview-member-writes",
        "049-terraform-drift-console",
        "050-preview-settings",
        "051-pe-dualstack-adopt",
        "052-terraform-managed-asg",
        "053-member-barriers",
        "054-recovery-automerge",
        "055-terraform-member-imports",
        "056-preview-address-lists",
        "057-nsg-barriers",
        "059-left-members",
        "060-handover-markers",
      ]);
      expect(await receipts()).toEqual(receipt);
      await checkPublic(replica);
      await restartServer("app", { db: current });
      await sql`insert into permission_check(environment_id,scope,role,missing,unverified,asg_writer)
        values (${envId},${"/subscriptions/" + subscriptionId},'Reader','{}','{}',null),
               (${envId},${"/subscriptions/" + subscriptionId},'Writer','{}','{}','{"missing":["optional"],"unverified":[]}')`.execute(
        db,
      );
      expect((await setupStatus(current, tenantId, adminId)).permissions).toBe(
        true,
      );
      await db
        .updateTable("environment")
        .set({
          scope: JSON.stringify({
            kind: "subscriptions",
            subscriptionIds: [subscriptionId],
          }),
        })
        .where("id", "=", envId)
        .execute();
      const oldCatalog = await oldDb.environmentCatalog(legacyWorker, tenantId);
      const entry = oldCatalog[0];
      if (!entry) throw new Error("Missing 039b Environment");
      expect(entry.environment.check.roles.map((r) => r.role)).toEqual([
        "Reader",
        "Writer",
      ]);
      expect(
        (await environmentCatalog(current, tenantId))[0]?.environment.check
          .roles,
      ).toContainEqual({
        role: "ASG Writer",
        scope: "/subscriptions/" + subscriptionId,
        missing: ["optional"],
        unverified: [],
      });
      await sql`update permission_check set asg_writer='{"missing":[],"unverified":[]}' where environment_id=${envId} and role='Writer'`.execute(
        db,
      );
      expect(
        await oldDb.saveObservations(legacyWorker, tenantId, oldCatalog, [
          { environment: entry.environment, members: entry.members },
        ]),
      ).toBe(true);
      expect(
        (
          await sql<{ fresh: boolean; due: boolean }>`select
        exists(select from permission_check where environment_id=${envId} and asg_writer is not null) fresh,
        next_check_at<=clock_timestamp()+interval '1 minute' due from environment where id=${envId}`.execute(
            db,
          )
        ).rows,
      ).toEqual([{ fresh: false, due: true }]);
      // Advance the due time and let the normal current worker inspect the same subscription.
      await sql`update environment set next_check_at=clock_timestamp() where id=${envId}`.execute(
        db,
      );
      await refreshDuePermissions({
        db: currentWorker,
        tenantId,
        azure: {
          verifySubscription: (id) => {
            expect(id).toBe(subscriptionId);
            return Promise.resolve();
          },
          groupInventory: () =>
            Promise.reject(Error("Unexpected management group")),
          permissions: (scope) => {
            expect(scope).toBe("/subscriptions/" + subscriptionId);
            return Promise.resolve([
              {
                actions: ["*"],
                notActions: [],
                dataActions: [],
                notDataActions: [],
                conditional: false,
                flowTableCondition: false,
              },
            ]);
          },
        },
      });
      expect(
        (await environmentCatalog(current, tenantId))[0]?.environment.check
          .roles,
      ).toContainEqual({
        role: "ASG Writer",
        scope: "/subscriptions/" + subscriptionId,
        missing: [],
        unverified: [],
      });
      expect(
        (
          await sql<{
            healthy: boolean;
          }>`select next_check_at>clock_timestamp()+interval '23 hours' healthy from environment where id=${envId}`.execute(
            db,
          )
        ).rows,
      ).toEqual([{ healthy: true }]);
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
      // An old Preview worker can finish an ordinary revision again after the
      // only new Object was created then deleted. Its historical revision still needs 039c.
      const fenceSet = (
        await db
          .insertInto("change_set")
          .values({
            owner_id: adminId,
            tenant_id: tenantId,
            base_version: 1,
            revision: 1,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      await sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb,value)
        values(${fenceSet},1,${object.id},${tenantId},${adminId},'addresses','create',${JSON.stringify(object)}::jsonb)`.execute(
        db,
      );
      const oldFinish = (revision: number) =>
        sql`insert into change_set_preview(set_id,revision,read_external_asgs,read_inventory_adopt,result,summary)
        values(${fenceSet},${revision},true,true,'{"status":"blocked","reason":"invalidInputs","edits":[]}','{}')`.execute(
          legacy,
        );
      await expect(oldFinish(1)).rejects.toThrow(
        "Managed ASG requires a capable Preview worker",
      );
      await sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb)
        values(${fenceSet},2,${object.id},${tenantId},${adminId},'addresses','delete')`.execute(
        db,
      );
      await sql`update change_set set revision=2 where id=${fenceSet}`.execute(
        db,
      );
      await oldFinish(2);
      await sql`update change_set set discarded=true where id=${fenceSet}`.execute(
        db,
      );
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
        (await sql`select from managed_asg_hold`.execute(db)).rows,
      ).toEqual([]);
      expect(await receipts()).toEqual(receipt);
      // A retained NIC Leave has no corresponding desired Object in Version 2.
      const nic = {
        nic: zone.managedNsgId.replace(
          /networksecuritygroups\/.+$/i,
          "networkinterfaces/historical-nic",
        ),
        asg: zone.managedNsgId.replace(
          /networksecuritygroups\/.+$/i,
          "applicationsecuritygroups/historical-asg",
        ),
        vnet: zone.vnetId + "-historical",
        owner: envId,
        ips: ["192.0.2.71"],
        desired: false,
      };
      const hold = { members: [nic], resources: [zone.managedNsgId] };
      await sql`insert into managed_asg_hold(id,first_version,value) values (${envId},2,${JSON.stringify(hold)}::jsonb)`.execute(
        current,
      );
      // An ARM Leave stays pending while the Deployed membership has the NIC.
      const confirmed = [
        [
          "asg",
          nic.asg,
          {
            id: nic.asg,
            environmentId: envId,
            vnetId: nic.vnet,
            location: null,
          },
          { kind: "asg", location: null, tags: {} },
        ],
        [
          "nic",
          nic.nic,
          {
            nicId: nic.nic,
            environmentId: envId,
            vnetId: nic.vnet,
            ips: nic.ips,
            asgs: [nic.asg],
            region: null,
          },
          { kind: "nic", asgs: [nic.asg], managed: [nic.asg] },
        ],
      ] as const;
      for (const [kind, resource, value, state] of confirmed)
        await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
          values(${envId},${kind},${resource},${JSON.stringify(value)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())`.execute(
          db,
        );
      expect(
        await pendingManagedAsgMembers(currentWorker, tenantId, []),
      ).toEqual([nic]);
      expect(
        await pendingManagedAsgMembers(currentWorker, "other-tenant", []),
      ).toEqual([]);
      await sql`insert into arm_deployment(environment_id,version) values(${envId},2) on conflict do nothing`.execute(
        db,
      );
      await withDeploymentLease(currentWorker, tenantId, envId, (conn, guard) =>
        prepareDeployment(
          conn,
          tenantId,
          envId,
          guard,
          new Date().toISOString(),
        ),
      );
      expect(
        (
          await sql`select plan_version from arm_deployment where environment_id=${envId} and version=2`.execute(
            currentWorker,
          )
        ).rows,
      ).toEqual([{ plan_version: 2 }]);
      const privateRows = (connection: typeof current) =>
        sql`select value from managed_asg_hold`.execute(connection);
      expect((await privateRows(legacy)).rows).toEqual([]);
      const checkHoldDtos = async () => {
        for (const server of [app, replica]) {
          for (const route of [
            "/api/versions/compare?from=0&to=2",
            "/api/versions/compare?from=1&to=2",
            "/api/versions/2/export",
            "/api/change-sets/" +
              initial.setId +
              "/previews/" +
              String(initial.revision),
          ]) {
            const dto = await read(server, route, admin);
            expect(dto.statusCode, route + " " + dto.body).toBe(200);
            for (const pin of [
              nic.nic,
              nic.asg,
              nic.vnet,
              ...nic.ips,
              "managedAsgHold",
            ])
              expect(dto.body, route).not.toContain(pin);
          }
        }
      };
      await checkHoldDtos();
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
            (${pending.setId},'object','public-control',1,2,null,'{"kind":"ip","id":"public-control","address":"10.1.1.1"}',null),
            (${pending.setId},'object','site-hidden',1,2,null,'{"kind":"ip","id":"site-hidden","address":"10.1.2.3"}',null)`.execute(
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
        expect(conflicts.body).not.toContain("site-hidden");
      }
      const mine = {
        ...visible,
        addresses: [{ subnetId: zone.subnetId, address: "10.0.4.99" }],
      };
      const branch = { ...object, workloads: [mine, hidden] };
      const adminDraft = await edit(
        admin,
        "merge-control",
        "Merge control",
        "create",
        { enabled: false },
      );
      const conflictId = randomUUID();
      await sql`insert into rebase_conflict(id,set_id,kind,entity_id,base_version,theirs_version,base,ours,theirs)
        values(${conflictId},${adminDraft.setId},'object',${object.id},1,2,null,${JSON.stringify(branch)}::jsonb,${JSON.stringify(object)}::jsonb)`.execute(
        db,
      );
      const merged = await app.inject({
        url: "/api/change-sets/current/conflicts/" + conflictId,
        method: "POST",
        cookies: admin,
        headers: { origin },
        payload: {
          revision: adminDraft.revision,
          token: adminDraft.token,
          choice: "edit",
          value: { ...branch, name: "Merged rename" },
        },
      });
      expect(merged.statusCode, merged.body).toBe(204);
      expect((await workspace(admin)).objects).toContainEqual({
        ...branch,
        name: "Merged rename",
        workloads: [hidden, mine],
      });
      // A custom policy installed after 039c keeps its original restrictive
      // visibility for all serving roles, including the capable API.
      await sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb,value)
        values(${pending.setId},2,'site-hidden',${tenantId},${scopedId},'addresses','create','{"id":"site-hidden","kind":"ip","address":"10.1.2.3"}')`.execute(
        db,
      );
      await sql`create policy operator_object_filter on object_operation using(object_id<>'site-hidden')`.execute(
        db,
      );
      for (const conn of [current, legacy])
        expect(
          (
            await sql`select object_id from object_operation where set_id=${pending.setId} and object_id='site-hidden'`.execute(
              conn,
            )
          ).rows,
        ).toEqual([]);
      const legacyWrite = () =>
        sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb)
      values(${pending.setId},2,${object.id},${tenantId},${scopedId},'addresses','delete')`.execute(
          legacy,
        );
      await expect(legacyWrite()).rejects.toThrow(
        "Managed Object requires a capable editor",
      );
      expect(await receipts()).toEqual(receipt);
      await sql`create policy operator_rule_filter on rule_base_value using (id<>'site-hidden')`.execute(
        db,
      );
      await sql`alter table rule_base_value enable row level security`.execute(
        db,
      );
      expect((await privateRows(current)).rows).toEqual([]);
      let planned = false;
      await withDeploymentLease(currentWorker, tenantId, envId, () => {
        planned = true;
        return Promise.resolve();
      });
      expect(planned).toBe(false);
      await checkHoldDtos();
      await sql`alter table rule_base_value disable row level security`.execute(
        db,
      );
      await sql`create policy operator_fact_filter on version_fact using(id<>'site-hidden');
        alter table version_fact enable row level security`.execute(db);
      expect((await privateRows(current)).rows).toEqual([]);
      await checkHoldDtos();
      await sql`alter table version_fact disable row level security`.execute(
        db,
      );
      await sql`revoke select on rule_base_value from ${sql.id(apiRole)}`.execute(
        db,
      );
      await sql`grant select(kind,id,value,first_version,end_version) on rule_base_value to ${sql.id(apiRole)}`.execute(
        db,
      );
      expect((await privateRows(current)).rows).toEqual([]);
      await checkHoldDtos();
    } finally {
      await Promise.all([app.close(), replica.close()]);
      await Promise.all([
        current.destroy(),
        legacy.destroy(),
        legacyWorker.destroy(),
        currentWorker.destroy(),
      ]);
      await sql`drop owned by ${roles}; drop role ${roles}`.execute(db);
    }
  },
);
