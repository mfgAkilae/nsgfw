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
import { openDatabase } from "../src/index.js";
import { seedDeploymentView } from "./deployment-view-fixture.js";
import * as original030 from "./fixtures/drift-resolution-030.js";

it.each(["029", "original 030"] as const)(
  "upgrades %s preserving the queue and permissions",
  async (start) => {
    if (!process.env.DATABASE_URL) throw Error("Missing test database");
    const schema = "drift_upgrade_" + randomUUID().replaceAll("-", ""),
      role = schema + "_api",
      id = randomUUID();
    const owner = openDatabase(process.env.DATABASE_URL, "migrate"),
      url = new URL(process.env.DATABASE_URL);
    url.searchParams.set("options", "-c search_path=" + schema);
    const db = openDatabase(url.href, "migrate");
    try {
      await owner.schema.createSchema(schema).execute();
      await sql`create role ${sql.id(role)}`.execute(db);
      const files = new FileMigrationProvider({
        fs,
        path,
        import: (f) => import(pathToFileURL(f).href) as Promise<Migration>,
        migrationFolder: fileURLToPath(
          new URL("../dist/migrations/", import.meta.url),
        ),
      });
      const migrations = await files.getMigrations();
      const migrate = async (name: string, legacy = false) => {
        const run = new Migrator({
          db,
          migrationTableSchema: schema,
          provider: {
            getMigrations: () =>
              Promise.resolve(
                legacy
                  ? { ...migrations, "030-drift-resolution": original030 }
                  : migrations,
              ),
          },
        });
        const result = await run.migrateTo(name);
        if (result.error)
          throw new Error("Migration failed: " + name, { cause: result.error });
      };
      await migrate("029-change-set-approval");
      await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,checked_at,next_check_at,inventory) values(${id},'test','environment','{}','ARM','nsg','rg',now(),now(),'verified')`.execute(
        db,
      );
      await sql`update instance_recovery set check_pending=false,checked_at=now()`.execute(
        db,
      );
      await seedDeploymentView(db, "test", id, "zone", "vnet");
      if (start === "original 030") {
        await migrate("030-drift-resolution", true);
        await sql`grant insert(automatic) on drift_overwrite to ${sql.id(role)}`.execute(
          db,
        );
        await sql`insert into drift_overwrite(environment_id,version,resource_id,baseline,differences,scopes,actor_name,automatic,consumed) select ${id},1,r,'{}','[]','[]','fixture',automatic,consumed from (values ('queued',true,false),('manual',false,false),('attempted',false,true)) t(r,automatic,consumed)`.execute(
          db,
        );
        await sql`update arm_resource_write set id='overwrite/'||(select id from drift_overwrite where resource_id='attempted'), resource_id='attempted',status='inflight',attempts=2,accepted=true where environment_id=${id} and position=2`.execute(
          db,
        );
      }
      const ledger = async () =>
        (
          await sql`select name,timestamp from kysely_migration order by name`.execute(
            db,
          )
        ).rows;
      const queue = async () =>
        (
          await sql`select to_jsonb(q)-'replaces' as row from drift_overwrite q order by resource_id`.execute(
            db,
          )
        ).rows;
      const attempts = async () =>
        (
          await sql<{
            write: { resource_id: string };
          }>`select to_jsonb(w) as write from arm_resource_write w order by version,id`.execute(
            db,
          )
        ).rows;
      const writes = await attempts();
      const prior = await ledger(),
        rows = start === "029" ? [] : await queue();
      if (start === "original 030") {
        expect(rows).toHaveLength(3);
        expect(
          writes.find((w) => w.write.resource_id === "attempted")?.write,
        ).toMatchObject({ status: "inflight", attempts: 2, accepted: true });
      }
      await migrate("031-recovery-resolution");
      const after = await ledger();
      expect(after.slice(0, prior.length)).toEqual(prior);
      expect(after.at(-1)).toMatchObject({ name: "031-recovery-resolution" });
      expect(await queue()).toEqual(rows);
      expect(await attempts()).toEqual(writes);
      if (start === "original 030") {
        const {
          rows: [grants],
        } =
          await sql`select has_column_privilege(${role},'drift_overwrite','replaces','INSERT') allowed,has_table_privilege(${role},'drift_overwrite','UPDATE') unsafe`.execute(
            db,
          );
        expect(grants).toEqual({ allowed: true, unsafe: false });
      }
      await sql`insert into drift_overwrite(environment_id,version,resource_id,baseline,differences,scopes,actor_name,automatic,replaces) values(${id},1,'queued','{}','[]','[]','reviewer',false,(select id from drift_overwrite where resource_id='queued'))`.execute(
        db,
      );
      await expect(
        sql`insert into drift_overwrite(environment_id,version,resource_id,baseline,differences,scopes,actor_name,automatic) values(${id},1,'queued','{}','[]','[]','duplicate',false)`.execute(
          db,
        ),
      ).rejects.toThrow(/unique/);
    } finally {
      await db.destroy();
      await owner.schema.dropSchema(schema).ifExists().cascade().execute();
      await sql`drop role if exists ${sql.id(role)}`.execute(owner);
      await owner.destroy();
    }
  },
);
