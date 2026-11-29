import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { migrate, openDatabase } from "../src/index.js";
import { publishedRuleBaseReader } from "../src/published-rule-base.js";

it("rechecks version, current database visibility and transactional changes before reusing a base", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing test database");
  const schema = "base_cache_" + randomUUID().replaceAll("-", "");
  const role = sql.id(schema + "_reader");
  const root = openDatabase(url, "migrate");
  const address = new URL(url);
  address.searchParams.set("options", "-c search_path=" + schema);
  const db = openDatabase(address.href, "migrate");
  try {
    await root.schema.createSchema(schema).execute();
    await migrate(db);
    await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false,identity_pending=false`.execute(
      db,
    );
    await sql`insert into rule_base_value(kind,id,first_version,value)
      values('zone','a',0,'{"id":"a","environmentId":"previous"}')`.execute(db);
    const read = publishedRuleBaseReader();
    const old = await read(db, "tenant", 0);
    expect(await read(db, "tenant", 0)).toBe(old);
    expect(Object.isFrozen(old.zones[0])).toBe(true);
    expect(await read(db, "other-tenant", 0)).not.toBe(old);
    await db.transaction().execute(async (trx) => {
      await sql`insert into rule_base_version values (1)`.execute(trx);
      await sql`update rule_base_value set end_version=1 where id='a'`.execute(
        trx,
      );
      await sql`insert into rule_base_value(kind,id,first_version,value)
        values('zone','a',1,'{"id":"a","environmentId":"next"}')`.execute(trx);
    });
    const next = await read(db, "tenant", 1);
    expect(next.zones[0]?.environmentId).toBe("next");
    expect((await read(db, "tenant", 0)).zones[0]?.environmentId).toBe(
      "previous",
    );

    // Prime the same version before changing its scopes directly.
    expect((await read(db, "tenant", 1)).zones[0]?.environmentId).toBe("next");
    await sql`update rule_base_value set value=jsonb_set(value,'{environmentId}','"moved"')
      where id='a' and first_version=1`.execute(db);
    expect((await read(db, "tenant", 1)).zones[0]?.environmentId).toBe("moved");

    // A restricted role may read the table but never inherit another role's rows.
    await sql`create role ${role}`.execute(db);
    await sql`grant usage on schema ${sql.id(schema)} to ${role}`.execute(db);
    await sql`grant select on rule_base_value,rule_base_generation,instance_recovery to ${role}`.execute(
      db,
    );
    await sql`grant select(id) on nsgfw_instance to ${role}`.execute(db);
    await sql`alter table rule_base_value enable row level security`.execute(
      db,
    );
    await db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      expect((await read(trx, "tenant", 1)).zones).toEqual([]);
    });
    await sql`alter table rule_base_value disable row level security`.execute(
      db,
    );
    await sql`grant update(value) on rule_base_value to ${role}`.execute(db);
    await db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      await sql`update rule_base_value set value=jsonb_set(value,'{environmentId}','"current"')
        where id='a' and first_version=1`.execute(trx);
    });
    expect((await read(db, "tenant", 1)).zones[0]?.environmentId).toBe(
      "current",
    );
    await sql`revoke select on rule_base_generation from ${role}`.execute(db);
    await db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      const fallback = await read(trx, "tenant", 1);
      expect(fallback.zones[0]?.environmentId).toBe("current");
      expect(await read(trx, "tenant", 1)).not.toBe(fallback);
    });
  } finally {
    await db.destroy();
    await root.schema.dropSchema(schema).ifExists().cascade().execute();
    await sql`drop role if exists ${role}`.execute(root);
    await root.destroy();
  }
});
