import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sql } from "kysely";
import {
  FileMigrationProvider,
  Migrator,
  type Migration,
} from "kysely/migration";
import { expect, it } from "vitest";
import { migrate, openDatabase } from "../src/index.js";
import { publishedRuleBaseReader } from "../src/published-rule-base.js";

it("preserves a serving Role policy through 039c and reuses only visible, current Managed Object pins", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw Error("Missing test database");
  const schema = "managed_cache_" + randomUUID().replaceAll("-", "");
  const role = sql.id(schema + "_reader");
  const address = new URL(url);
  address.searchParams.set("options", "-c search_path=" + schema);
  const db = openDatabase(address.href, "migrate");
  const read = publishedRuleBaseReader();
  const serve = () =>
    db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      return read(trx, "tenant", 0);
    });
  const object = {
    id: "members",
    kind: "managedAsg",
    name: "Members",
    workloads: [
      {
        id: "endpoint",
        name: "Endpoint",
        kind: "privateEndpoint",
        environmentId: "sandbox",
        vnetId: "vnet",
        addresses: [{ subnetId: "subnet", address: "10.0.0.8" }],
      },
    ],
  };
  try {
    await db.schema.createSchema(schema).execute();
    const previous = new Migrator({
      db,
      migrationTableSchema: schema,
      provider: new FileMigrationProvider({
        fs,
        path,
        migrationFolder: fileURLToPath(
          new URL("../dist/migrations/", import.meta.url),
        ),
        import: (file) =>
          import(pathToFileURL(file).href) as Promise<Migration>,
      }),
    });
    const { error } = await previous.migrateTo("039b-external-asg");
    if (error) throw Error("039b migration failed", { cause: error });
    await sql`create role ${role}`.execute(db);
    await sql`grant usage on schema ${sql.id(schema)} to ${role}`.execute(db);
    await sql`grant select(id) on nsgfw_instance to ${role}`.execute(db);
    await sql`grant select on rule_base_generation,instance_recovery to ${role}`.execute(
      db,
    );
    await sql`grant select(kind,id,first_version,end_version,value) on rule_base_value to ${role}`.execute(
      db,
    );
    await sql`insert into rule_base_value(kind,id,first_version,value) values
      ('address','public',0,'{"kind":"ip","id":"public","name":"Public","address":"10.0.0.2"}'),
      ('address','restricted',0,'{"kind":"ip","id":"restricted","name":"Restricted","address":"10.0.0.3"}'),
      ('address',${object.id},0,${JSON.stringify(object)}::jsonb)`.execute(db);
    await sql`create policy visible_objects on rule_base_value for select to ${role} using (kind<>'address' or id='public')`.execute(
      db,
    );
    await sql`alter table rule_base_value enable row level security`.execute(
      db,
    );
    await sql`update instance_recovery set check_pending=false,identity_pending=false,checked_at=now()`.execute(
      db,
    );
    const before = await serve();
    expect(before.addresses.map((a) => a.id)).toEqual(["public"]);
    await migrate(db);
    const filtered = await serve();
    expect(filtered.addresses).toEqual(before.addresses);
    expect(await serve()).not.toBe(filtered);
    await db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      const { rows } =
        await sql`select kind,value,managed_asg from rule_base_value where id=${object.id}`.execute(
          trx,
        );
      expect(rows).toEqual([]);
    });
    const setId = randomUUID();
    await sql`insert into user_preferences(tenant_id,object_id) values ('tenant','editor')`.execute(
      db,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision)
      values (${setId},'tenant','editor',0,1)`.execute(db);
    await sql`grant insert on change_set_preview to ${role}`.execute(db);
    await sql`grant select on change_set,environment,inventory_poll,zone_operation to ${role}`.execute(
      db,
    );
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`set local role ${role}`.execute(trx);
        await sql`insert into change_set_preview(set_id,revision,result,summary,
        read_zone_operations,read_history_operations,read_import_operations,read_folder_operations,
        read_inventory_adopt,read_external_asgs,read_managed_asgs)
        values (${setId},1,'{}','{}',true,true,true,true,true,true,true)`.execute(
          trx,
        );
      }),
    ).rejects.toThrow(
      "Managed ASG requires a capable Preview worker and publisher",
    );

    await sql`alter table rule_base_value disable row level security`.execute(
      db,
    );
    const base = await serve();
    expect(base.addresses).toContainEqual(object);
    expect(await serve()).toBe(base);
    const edited = { ...object, workloads: [] };
    await sql`update rule_base_value set managed_asg=${JSON.stringify(edited)}::jsonb where id=${object.id}`.execute(
      db,
    );
    const current = await serve();
    expect(current.addresses).toContainEqual(edited);
    expect(await serve()).toBe(current);
    await sql`revoke select(managed_asg) on rule_base_value from ${role}`.execute(
      db,
    );
    expect(
      (await serve()).addresses.map((address) => address.id).sort(),
    ).toEqual(["public", "restricted"]);
  } finally {
    await db.schema.dropSchema(schema).ifExists().cascade().execute();
    await sql`drop role if exists ${role}`.execute(db);
    await db.destroy();
  }
});

it("waits for a publication in another schema before 039c writes the Rule Base", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw Error("Missing test database");
  const schema = "managed_lock_" + randomUUID().replaceAll("-", "");
  const address = new URL(url);
  address.searchParams.set("options", "-c search_path=" + schema);
  const db = openDatabase(address.href, "migrate");
  const other = openDatabase(url, "migrate");
  try {
    await db.schema.createSchema(schema).execute();
    const previous = new Migrator({
      db,
      migrationTableSchema: schema,
      provider: new FileMigrationProvider({
        fs,
        path,
        migrationFolder: fileURLToPath(
          new URL("../dist/migrations/", import.meta.url),
        ),
        import: (file) =>
          import(pathToFileURL(file).href) as Promise<Migration>,
      }),
    });
    const { error } = await previous.migrateTo("039b-external-asg");
    if (error) throw Error("039b migration failed", { cause: error });
    const publication = await other.startTransaction().execute();
    let upgrade: Promise<void> | undefined;
    try {
      const {
        rows: [holder],
      } = await sql<{
        pid: number;
      }>`select pg_backend_pid() as pid, pg_advisory_xact_lock(1314080582,69)`.execute(
        publication,
      );
      if (!holder) throw Error("Publication session did not return a PID");
      upgrade = migrate(db);
      void upgrade.catch(() => undefined);
      await expect
        .poll(async () => {
          const { rows } = await sql<{
            waiting: boolean;
          }>`select exists(select from pg_stat_activity a where a.datname=current_database()
            and ${holder.pid}=any(pg_blocking_pids(a.pid))) as waiting`.execute(
            db,
          );
          return rows[0]?.waiting;
        })
        .toBe(true);
      await publication.commit().execute();
    } catch (failure) {
      await publication.rollback().execute();
      throw failure;
    }
    await upgrade;
    const { rows } = await sql<{
      name: string;
    }>`select name from kysely_migration where name='039c-managed-asg'`.execute(
      db,
    );
    expect(rows).toEqual([{ name: "039c-managed-asg" }]);
  } finally {
    await db.schema.dropSchema(schema).ifExists().cascade().execute();
    await Promise.all([db.destroy(), other.destroy()]);
  }
});
