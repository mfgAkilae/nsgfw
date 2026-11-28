import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FileMigrationProvider,
  Migrator,
  type Migration,
} from "kysely/migration";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  auditTransaction,
  changeAssignment,
  endSession,
  migrate,
  openDatabase,
  replaceSession,
  sessionGrants,
  setupStatus,
} from "../src/index.js";

it.each(["delegated", "signed-out", "denied", "new", "expiry-worker"] as const)(
  "preserves bootstrap status upgrading a %s Instance",
  async (state) => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required for upgrade tests.");
    const schema = "upgrade_" + randomUUID().replaceAll("-", "");
    const owner = openDatabase(url, "migrate");
    const role = schema + "_api";
    let createdRole = false;
    const scoped = new URL(url);
    scoped.searchParams.set(
      "options",
      [scoped.searchParams.get("options"), "-c search_path=" + schema]
        .filter(Boolean)
        .join(" "),
    );
    const db = openDatabase(scoped.href, "migrate");

    try {
      await owner.schema.createSchema(schema).execute();
      const legacy = new Migrator({
        db,
        migrationTableSchema: schema,
        provider: new FileMigrationProvider({
          fs,
          path,
          import: (file) =>
            import(pathToFileURL(file).href) as Promise<Migration>,
          migrationFolder: fileURLToPath(
            new URL("../dist/migrations/", import.meta.url),
          ),
        }),
      });
      const { error } = await legacy.migrateTo(
        state === "expiry-worker"
          ? "015-rule-expiry"
          : state === "delegated"
            ? "014-rebase"
            : "013b-audit-verification",
      );
      if (error) throw new Error("Legacy migration failed", { cause: error });

      const tenant = randomUUID(),
        bootstrap = randomUUID(),
        delegate = randomUUID();
      if (state === "expiry-worker") {
        await sql`create role ${sql.id(role)}`.execute(owner);
        createdRole = true;
        await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(role)}`.execute(
          db,
        );
        await sql`grant insert on rule_expiry_action to ${sql.id(role)}`.execute(
          db,
        );
      }
      if (state === "delegated") {
        // The released API could change flushConnection without inserting Environments.
        await sql`create role ${sql.id(role)}`.execute(owner);
        createdRole = true;
        await sql`grant insert on auth_session to ${sql.id(role)}`.execute(db);
        await sql`grant select, update(flush_connection) on environment to ${sql.id(role)}`.execute(
          db,
        );
        await db
          .insertInto("user_preferences")
          .values({ tenant_id: tenant, object_id: bootstrap })
          .execute();
        await db
          .insertInto("auth_session")
          .values({
            tenant_id: tenant,
            object_id: bootstrap,
            display_name: "Bootstrap",
            instance_admin: true,
            session_hash: "original",
          })
          .execute();
        expect(
          await changeAssignment(
            db,
            tenant,
            { id: bootstrap, name: "Bootstrap", sessionHash: "original" },
            {
              kind: "user",
              principalId: delegate,
              scope: "instance",
              role: "admin",
            },
          ),
        ).toBe(204);
        await endSession(db, "original");
      }
      if (state === "signed-out" || state === "denied") {
        await auditTransaction(db, (_trx, record) => {
          record({
            tenantId: tenant,
            actorId: bootstrap,
            actor: "Original principal",
            kind: state === "signed-out" ? "access" : "denied",
            action: "signIn",
            subject: "Session",
            reason:
              state === "signed-out"
                ? "Signed in to the console"
                : "Console Role required",
            result: state === "signed-out" ? "success" : "noAccess",
            scopes: ["instance"],
          });
        });
      }
      await migrate(db);
      if (state === "expiry-worker") {
        await db.transaction().execute(async (trx) => {
          await sql`set local role ${sql.id(role)}`.execute(trx);
          await sql`select overrides from instance_settings where tenant_id=${tenant}`.execute(
            trx,
          );
          await sql`select name,hits_window_days from environment where tenant_id=${tenant}`.execute(
            trx,
          );
          expect(
            (
              await sql`select has_column_privilege(current_user,'instance_settings','overrides','UPDATE') as writable`.execute(
                trx,
              )
            ).rows,
          ).toEqual([{ writable: false }]);
        });
      }
      if (state === "delegated") {
        const { rows } = await sql<{
          settings: boolean;
          permissions: boolean;
          checkpoint: boolean;
        }>`
          select has_column_privilege(${role},'environment','drift_poll_minutes','UPDATE') as settings,
                 has_table_privilege(${role},'permission_check','SELECT') as permissions,
                 has_column_privilege(${role},'arm_resource_write','status','UPDATE') as checkpoint
        `.execute(db);
        expect(rows[0]).toEqual({
          settings: true,
          permissions: true,
          checkpoint: false,
        });
      }
      await replaceSession(db, undefined, {
        tenant_id: tenant,
        object_id: delegate,
        display_name: "Delegate",
        session_hash: "delegate",
        instance_admin: false,
      });
      const grants = await sessionGrants(db, tenant, {
        id: delegate,
        sessionHash: "delegate",
      });
      expect(grants).toEqual(
        state === "delegated" ? [{ scope: "instance", role: "admin" }] : [],
      );
      expect((await setupStatus(db, tenant, delegate)).bootstrap).toBe(
        state === "delegated" || state === "signed-out",
      );
    } finally {
      await db.destroy();
      try {
        await owner.schema.dropSchema(schema).ifExists().cascade().execute();
        if (createdRole) await sql`drop role ${sql.id(role)}`.execute(owner);
      } finally {
        await owner.destroy();
      }
    }
  },
);
