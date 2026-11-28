import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FileMigrationProvider,
  Migrator,
  type Migration,
} from "kysely/migration";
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

it.each(["delegated", "signed-out", "denied", "new"] as const)(
  "preserves bootstrap status upgrading a %s Instance",
  async (state) => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required for upgrade tests.");
    const schema = "upgrade_" + randomUUID().replaceAll("-", "");
    const owner = openDatabase(url, "migrate");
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
      const { error } = await legacy.migrateTo("013b-audit-verification");
      if (error) throw new Error("Legacy migration failed", { cause: error });

      const tenant = randomUUID(),
        bootstrap = randomUUID(),
        delegate = randomUUID();
      if (state === "delegated") {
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
      } finally {
        await owner.destroy();
      }
    }
  },
);
