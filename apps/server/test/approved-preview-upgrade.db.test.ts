import { randomUUID } from "node:crypto";
import {
  previousSplitRoleGrants,
  splitRoleGrants,
} from "../../../scripts/split-role-grants.ts";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  migrate,
  migrateJobQueue,
  openDatabase,
  publishScheduledCommits,
} from "@nsgfw/db";
import {
  address,
  addSecondZone,
  app,
  db,
  edit,
  options,
  origin,
  post,
  previous034Module,
  readyPreview,
  replica,
  restartServer,
  schema,
  session,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

async function expectDedicatedPublisher(role: string) {
  const grants = await sql<{
    schedule: string[];
    writable: string[];
    notice: string[];
    invite: boolean;
    capture: boolean;
  }>`
    select array(select priv from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) priv
      where has_table_privilege(${role},'scheduled_commit',priv)) as schedule,
    array(select attname::text from pg_attribute where attrelid='scheduled_commit'::regclass
      and attnum>0 and not attisdropped and has_column_privilege(${role},attrelid,attname,'UPDATE') order by attname) as writable,
    array(select priv from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) priv
      where has_table_privilege(${role},'scheduled_commit_notice',priv)) as notice,
    has_table_privilege(${role},'change_set_coeditor','INSERT') as invite,
    has_table_privilege(${role},'approved_preview','INSERT') as capture
  `.execute(db);
  expect(grants.rows).toEqual([
    {
      schedule: ["SELECT", "DELETE"],
      writable: ["description", "id", "ticket"],
      notice: ["SELECT", "INSERT"],
      invite: false,
      capture: false,
    },
  ]);
}

it("provisions a fresh column-level publisher without co-editor or schedule-creation rights", async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const publisher = "publisher_" + suffix,
    api = "api_" + suffix,
    worker = "worker_" + suffix;
  const roles = sql.join([sql.id(publisher), sql.id(api), sql.id(worker)]);
  await db.transaction().execute(async (trx) => {
    await sql`create role ${sql.id(publisher)} login;
      grant select on change_set_coeditor to ${sql.id(publisher)};
      grant insert(actor_name) on version_commit to ${sql.id(publisher)}`.execute(
      trx,
    );
    await sql.raw(await splitRoleGrants(api, worker, true)).execute(trx);
  });
  try {
    await expectDedicatedPublisher(publisher);
    await expectDedicatedPublisher(worker);
    expect(
      (
        await sql`select
      has_column_privilege(${worker},'version_commit','translation_pending','INSERT') as publish,
      has_column_privilege(${api},'change_set','retranslation_engine','SELECT') as read,
      has_column_privilege(${worker},'change_set','retranslation_engine','INSERT') as prepare,
      has_table_privilege(${worker},'inventory_poll','UPDATE') as observe,
      has_table_privilege(${api},'inventory_poll','UPDATE') as api_observe`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      {
        publish: true,
        read: true,
        prepare: true,
        observe: true,
        api_observe: false,
      },
    ]);
  } finally {
    await sql`drop owned by ${roles}; drop role ${roles}`.execute(db);
  }
});

it.runIf(!!process.env.NSGFW_034_ROOT)(
  "upgrades an approved 034 draft and queued job, preserving the scoped diff and dedicated publisher permissions",
  { meta: { from034: true }, timeout: 60000 },
  async () => {
    const owner = await session(randomUUID()),
      reviewer = await session(randomUUID());
    const api = "api_" + schema,
      worker = "worker_" + schema,
      queue = "boss_" + schema;
    const old = (await import(
      previous034Module("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const pwd = randomUUID();
    const roles = sql.join([sql.id(api), sql.id(worker)]);
    const legacyGrants = await previousSplitRoleGrants(
      previous034Module,
      api,
      worker,
    );
    await sql
      .raw(legacyGrants.replaceAll(" login;", " login password '" + pwd + "';"))
      .execute(db);
    const login = (role: string) => {
      const u = new URL(address);
      u.username = role;
      u.password = pwd;
      return openDatabase(u.href);
    };
    const oldApi = (await import(
      previous034Module("apps/server/dist/http.js")
    )) as typeof import("../src/http.js");
    const oldUrl = new URL(address);
    oldUrl.username = api;
    oldUrl.password = pwd;
    const legacyDb = old.openDatabase(oldUrl.href);
    const apiDb = login(api),
      workerDb = login(worker);
    const call = (
      who: Cookies,
      path: string,
      payload?: object,
      method: "POST" | "PUT" | "GET" = payload ? "POST" : "GET",
    ) =>
      app.inject({
        url: path,
        cookies: who,
        method,
        headers: { origin },
        ...(payload && { payload }),
      });
    try {
      await sql`grant usage on schema ${sql.id(schema)} to ${roles};
    grant select,insert on audit_entry to ${roles};
    grant select,update(delivered) on audit_stdout to ${roles};
    grant select,insert(tenant_id,object_id,refresh_until),update(groups,checked_at,refresh_until) on bearer_membership to ${roles};
    grant select on resource_drift,drift_check to ${roles};
    revoke insert,delete on change_set_coeditor from ${sql.id(worker)}`.execute(
        db,
      );
      await restartServer("app", { db: legacyDb }, oldApi.buildAppServer);
      await restartServer("replica", { db: legacyDb }, oldApi.buildAppServer);
      const level = (level: string) =>
        call(owner, "/api/instance/approval", { level }, "PUT");
      await addSecondZone("other", zone.settings.egressPosture, true);
      const edgeOnly = { source: [zone.id], destination: [zone.id] };
      await level("none");
      const first = await edit(
        reviewer,
        "base",
        "Old description",
        "create",
        edgeOnly,
      );
      expect((await post(app, reviewer, first)).statusCode).toBe(201);
      await level("four-eyes");
      const draft = await edit(owner, "pending", "Pending", "create");
      const path = "/api/change-sets/" + draft.setId;
      const token = (await call(owner, "/api/change-sets")).json<{
        token: string;
      }>().token;
      expect(
        (
          await call(
            owner,
            path + "/details",
            { token, description: "Approved before upgrade", ticket: "" },
            "PUT",
          )
        ).statusCode,
      ).toBe(204);
      for (const [who, decision] of [
        [owner, "submit"],
        [reviewer, "approve"],
      ] as const)
        expect(
          (
            await call(who, path + "/decision", {
              revision: draft.revision,
              decision,
            })
          ).statusCode,
        ).toBe(204);
      await old.migrateJobQueue(address.href, queue);
      await sql`insert into ${sql.table(queue + ".job")}(name,data) values('environment-permissions','{}')`.execute(
        db,
      );
      await migrate(db);
      await expectDedicatedPublisher(worker);
      await migrateJobQueue(address.href, queue);
      expect(
        (
          await sql`select from ${sql.table(queue + ".job")} where name='environment-permissions'`.execute(
            db,
          )
        ).rows,
      ).toHaveLength(1);
      await restartServer("app", { db: apiDb });
      // The rolling 034 replica can still read this revision but cannot approve an unseen Preview.
      expect(
        (
          await replica.inject({
            url: path + "/previews/" + String(draft.revision),
            cookies: reviewer,
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await replica.inject({
            url: path + "/decision",
            method: "POST",
            cookies: reviewer,
            headers: { origin },
            payload: { revision: draft.revision, decision: "approve" },
          })
        ).statusCode,
      ).toBe(500);
      const scopedId = randomUUID(),
        scoped = await session(scopedId, false);
      expect(
        (
          await call(
            owner,
            "/api/access/assignments",
            {
              kind: "user",
              principalId: scopedId,
              scope: "zone:" + zone.id,
              role: "approver",
            },
            "PUT",
          )
        ).statusCode,
      ).toBe(204);
      const view = (
        await call(scoped, path + "/previews/" + String(draft.revision))
      ).json<{
        approvalChanges: {
          before: object;
          after: object;
          beforePreview: object;
          afterPreview: object;
          legacyPreviewOnly: boolean;
        }[];
      }>();
      const comparison = view.approvalChanges[0];
      expect(comparison).toMatchObject({
        before: {},
        after: {},
        legacyPreviewOnly: true,
      });
      expect(comparison?.after).toEqual(comparison?.before);
      expect(comparison?.afterPreview).toEqual(comparison?.beforePreview);
      const current = async () =>
        (await call(owner, "/api/change-sets/current/preview")).json<{
          token: string;
        }>();
      const scheduled = await call(owner, "/api/versions/schedule", {
        ...draft,
        token: (await current()).token,
        schedule: { at: new Date(Date.now() + 3600000).toISOString() },
      });
      expect(scheduled.statusCode, scheduled.body).toBe(202);
      await sql`update scheduled_commit set due_at=clock_timestamp()`.execute(
        db,
      );
      const tick = () =>
        publishScheduledCommits(
          workerDb,
          { tenantId, paths: options.paths },
          () => Promise.resolve("Stage 1 denied"),
        );
      await tick();
      await tick();
      expect(
        (await sql`select reason from scheduled_commit_notice`.execute(db))
          .rows,
      ).toEqual([{ reason: "precheckFailed" }]);
      expect(
        (await sql`select from scheduled_commit`.execute(db)).rows,
      ).toEqual([]);
      await level("none");
      const changed = await edit(
        reviewer,
        "base",
        "New description",
        "edit",
        edgeOnly,
      );
      expect((await post(app, reviewer, changed)).statusCode).toBe(201);
      await level("four-eyes");
      await readyPreview(owner);
      const inbox = (await call(reviewer, "/api/change-sets/reviews")).json<
        {
          id: string;
          state: string;
          scopes: { scope: string; missing: boolean }[];
        }[]
      >();
      const entry = inbox.find((row) => row.id === draft.setId);
      expect(entry?.state).toBe("submitted");
      expect(
        entry?.scopes.find((row) => row.scope === "zone:edge")?.missing,
      ).toBe(true);
      expect(
        entry?.scopes.find((row) => row.scope === "zone:other")?.missing,
      ).toBe(false);
    } finally {
      await restartServer("app", {});
      await restartServer("replica", {});
      await Promise.all([
        workerDb.destroy(),
        apiDb.destroy(),
        legacyDb.destroy(),
      ]);
      await db.schema.dropSchema(queue).ifExists().cascade().execute();
      await sql`drop owned by ${roles}`.execute(db);
      await sql`drop role ${roles}`.execute(db);
    }
  },
);
