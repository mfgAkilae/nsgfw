import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { observedPreviewState } from "../src/draft-previews.js";
import { openDatabase } from "../src/index.js";
import { previewDeployedResourcesReader } from "../src/preview-deployed-state.js";

it("reuses only the deployed rows visible to the current Preview snapshot", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing test database");
  const schema = "deployed_cache_" + randomUUID().replaceAll("-", "");
  const role = sql.id(schema + "_reader");
  const address = new URL(url);
  address.searchParams.set("options", "-c search_path=" + schema);
  const root = openDatabase(url, "migrate");
  const db = openDatabase(address.href, "migrate");
  const reader = previewDeployedResourcesReader();
  const run = db.transaction().setIsolationLevel("repeatable read");
  const sameSnapshot = (tenant = "one") =>
    run.execute(async (trx) => {
      const cached = await observedPreviewState(trx, tenant, reader);
      expect(cached).toEqual(await observedPreviewState(trx, tenant));
      return cached;
    });
  try {
    await root.schema.createSchema(schema).execute();
    await sql`create table environment (id text primary key, tenant_id text not null)`.execute(
      db,
    );
    await sql`create table deployed_state (
      environment_id text not null references environment(id),
      kind text not null, resource_id text not null, arm_state jsonb, value jsonb not null,
      primary key(environment_id,kind,resource_id)
    )`.execute(db);
    await sql`create table network_observation (
      environment_id text primary key references environment(id), complete boolean not null, snapshot jsonb not null
    )`.execute(db);
    await sql`insert into environment values ('a','one'),('b','one'),('c','two')`.execute(
      db,
    );
    await sql`insert into deployed_state values
      ('a','nsg','nsg-a',null,'{"managedNsgId":"nsg-a"}'),
      ('b','subnet','subnet-b',null,'{"subnetId":"subnet-b","nsgId":"nsg-a"}'),
      ('c','nsg','nsg-c',null,'{"managedNsgId":"nsg-c"}')`.execute(db);
    await sql`insert into network_observation values ('a',true,'{"vnets":[{"id":"a"}]}')`.execute(
      db,
    );

    const initial = await sameSnapshot();
    expect(initial.resources.map((row) => row.resource_id)).toEqual([
      "nsg-a",
      "subnet-b",
    ]);
    expect((await sameSnapshot()).resources).toBe(initial.resources);
    expect(Object.isFrozen(initial.resources[0]?.value)).toBe(true);

    await sql`update network_observation set snapshot='{"vnets":[{"id":"changed"}]}'`.execute(
      db,
    );
    const refreshedPeering = await sameSnapshot();
    expect(refreshedPeering.resources).toBe(initial.resources);
    expect(refreshedPeering.observedVnets).toEqual([{ id: "changed" }]);

    await run.execute(async (trx) => {
      await sql`select count(*) from environment`.execute(trx);
      await db.transaction().execute(async (writer) => {
        await sql`update deployed_state
          set value='{"managedNsgId":"nsg-a","changed":true}',arm_state='{"kind":"nsg"}'
          where resource_id='nsg-a'`.execute(writer);
        await sql`delete from deployed_state where resource_id='subnet-b'`.execute(
          writer,
        );
        await sql`insert into deployed_state values
          ('a','subnet','subnet-a',null,'{"subnetId":"subnet-a","nsgId":"nsg-a"}')`.execute(
          writer,
        );
      });
      const concurrent = await observedPreviewState(trx, "one", reader);
      expect(concurrent).toEqual(await observedPreviewState(trx, "one"));
      expect(concurrent.resources).toBe(initial.resources);
    });
    const modified = await sameSnapshot();
    expect(modified.resources.map((row) => row.resource_id)).toEqual([
      "nsg-a",
      "subnet-a",
    ]);
    expect(modified.resources[0]?.value).toMatchObject({ changed: true });
    expect(modified.resources[0]?.arm_state).toEqual({ kind: "nsg" });
    expect((await sameSnapshot()).resources).toBe(modified.resources);

    await db.transaction().execute(async (writer) => {
      await sql`delete from deployed_state where resource_id='nsg-a'`.execute(
        writer,
      );
      await sql`insert into deployed_state values
        ('a','nsg','nsg-a',null,'{"managedNsgId":"nsg-a","reinserted":true}')`.execute(
        writer,
      );
    });
    const reinserted = await sameSnapshot();
    expect(reinserted.resources).not.toBe(modified.resources);
    expect(reinserted.resources[0]?.value).toMatchObject({ reinserted: true });
    expect(reinserted.resources[0]?.arm_state).toBeNull();

    await sql`update environment set tenant_id='two' where id='a'`.execute(db);
    expect((await sameSnapshot()).resources).toHaveLength(0);
    const moved = await sameSnapshot("two");
    expect(moved.resources.map((row) => row.resource_id)).toEqual([
      "nsg-a",
      "nsg-c",
      "subnet-a",
    ]);
    await sql`vacuum full deployed_state`.execute(db);
    const rewritten = await sameSnapshot("two");
    expect(rewritten.resources).toEqual(moved.resources);
    expect(rewritten.resources).not.toBe(moved.resources);

    const tuple = () =>
      sql<{
        tid: string;
        xid: string;
      }>`select ctid::text as tid, xmin::text as xid
        from deployed_state where resource_id='nsg-a'`.execute(db);
    const beforeFreeze = await tuple();
    await sql`vacuum (freeze) deployed_state`.execute(db);
    expect((await tuple()).rows).toEqual(beforeFreeze.rows);
    expect((await sameSnapshot("two")).resources).toBe(rewritten.resources);

    await db.transaction().execute(async (older) => {
      await sql`select pg_current_xact_id()`.execute(older);
      await sql`update deployed_state set value=value where resource_id='nsg-a'`.execute(
        db,
      );
      const freshWithOlderTransaction = await sameSnapshot("two");
      expect(freshWithOlderTransaction).toEqual(rewritten);
      expect(Object.isFrozen(freshWithOlderTransaction.resources)).toBe(false);
    });
    expect(Object.isFrozen((await sameSnapshot("two")).resources)).toBe(true);

    await sql`create role ${role}`.execute(root);
    await sql`grant usage on schema ${sql.id(schema)} to ${role}`.execute(db);
    await sql`grant select on environment,network_observation to ${role}`.execute(
      db,
    );
    await sql`grant select (environment_id,kind,resource_id,arm_state,value) on deployed_state to ${role}`.execute(
      db,
    );
    const restricted = () =>
      run.execute(async (trx) => {
        await sql`set local role ${role}`.execute(trx);
        return observedPreviewState(trx, "two", reader);
      });
    const fallback = await restricted();
    expect(fallback.resources).toEqual(rewritten.resources);
    expect(Object.isFrozen(fallback.resources)).toBe(false);
    await sql`grant select on deployed_state to ${role}`.execute(db);
    const granted = await restricted();
    expect(granted.resources).toEqual(fallback.resources);
    expect((await restricted()).resources).toBe(granted.resources);
    await sql`revoke select (value),select on deployed_state from ${role}`.execute(
      db,
    );
    await expect(restricted()).rejects.toThrow(/permission denied/i);

    await db.transaction().execute(async (trx) => {
      const uncached = await observedPreviewState(trx, "two", reader);
      expect(uncached).toEqual(rewritten);
      expect(Object.isFrozen(uncached.resources)).toBe(false);
    });
  } finally {
    await db.destroy();
    await root.schema.dropSchema(schema).ifExists().cascade().execute();
    await sql`drop role if exists ${role}`.execute(root);
    await root.destroy();
  }
});
