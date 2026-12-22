import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { observedPreviewState } from "../src/draft-previews.js";
import { openDatabase } from "../src/index.js";
import {
  deployedRows,
  previewDeployedMembersReader,
  previewDeployedResourcesReader,
  previewDeployedRowsReader,
} from "../src/preview-deployed-state.js";

// Deployed membership shares the guarded projection of the Deployed state.
const relations = ["deployed_state", "deployed_member"] as const;

it.each(relations)(
  "reuses only the %s rows visible to the current Preview snapshot",
  async (relation) => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("Missing test database");
    const schema = "deployed_cache_" + randomUUID().replaceAll("-", "");
    const role = sql.id(schema + "_reader");
    const table = sql.table(relation);
    const other = sql.table(
      relation === "deployed_state" ? "deployed_member" : "deployed_state",
    );
    const address = new URL(url);
    address.searchParams.set("options", "-c search_path=" + schema);
    const root = openDatabase(url, "migrate");
    const db = openDatabase(address.href, "migrate");
    const resourcesReader = previewDeployedResourcesReader();
    const membersReader = previewDeployedMembersReader();
    const run = db.transaction().setIsolationLevel("repeatable read");
    const observe = async (trx: typeof db, tenant: string, cached: boolean) => {
      const state = await observedPreviewState(
        trx,
        tenant,
        cached ? resourcesReader : undefined,
        cached ? membersReader : undefined,
      );
      return {
        observedVnets: state.observedVnets,
        resources:
          relation === "deployed_state" ? state.resources : state.members,
      };
    };
    const sameSnapshot = (tenant = "one") =>
      run.execute(async (trx) => {
        const cached = await observe(trx, tenant, true);
        expect(cached).toEqual(await observe(trx, tenant, false));
        return cached;
      });
    try {
      await root.schema.createSchema(schema).execute();
      await sql`create table environment (id text primary key, tenant_id text not null,
      deployment_mode text not null default 'ARM')`.execute(db);
      for (const name of relations)
        await sql`create table ${sql.table(name)} (
        environment_id text not null references environment(id),
        kind text not null, resource_id text not null, arm_state jsonb, value jsonb not null,
        primary key(environment_id,kind,resource_id)
      )`.execute(db);
      await sql`create table environment_member (resource text primary key, environment_id text not null)`.execute(
        db,
      );
      await sql`create table network_observation (
      environment_id text primary key references environment(id), complete boolean not null, snapshot jsonb not null
    )`.execute(db);
      await sql`insert into environment values ('a','one'),('b','one'),('c','two')`.execute(
        db,
      );
      await sql`insert into ${table} values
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
          await sql`update ${table}
          set value='{"managedNsgId":"nsg-a","changed":true}',arm_state='{"kind":"nsg"}'
          where resource_id='nsg-a'`.execute(writer);
          await sql`delete from ${table} where resource_id='subnet-b'`.execute(
            writer,
          );
          await sql`insert into ${table} values
          ('a','subnet','subnet-a',null,'{"subnetId":"subnet-a","nsgId":"nsg-a"}')`.execute(
            writer,
          );
        });
        const concurrent = await observe(trx, "one", true);
        expect(concurrent).toEqual(await observe(trx, "one", false));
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
        await sql`delete from ${table} where resource_id='nsg-a'`.execute(
          writer,
        );
        await sql`insert into ${table} values
        ('a','nsg','nsg-a',null,'{"managedNsgId":"nsg-a","reinserted":true}')`.execute(
          writer,
        );
      });
      const reinserted = await sameSnapshot();
      expect(reinserted.resources).not.toBe(modified.resources);
      expect(reinserted.resources[0]?.value).toMatchObject({
        reinserted: true,
      });
      expect(reinserted.resources[0]?.arm_state).toBeNull();

      await sql`update environment set tenant_id='two' where id='a'`.execute(
        db,
      );
      expect((await sameSnapshot()).resources).toHaveLength(0);
      const moved = await sameSnapshot("two");
      expect(moved.resources.map((row) => row.resource_id)).toEqual([
        "nsg-a",
        "nsg-c",
        "subnet-a",
      ]);
      await sql`vacuum full ${table}`.execute(db);
      const rewritten = await sameSnapshot("two");
      expect(rewritten.resources).toEqual(moved.resources);
      expect(rewritten.resources).not.toBe(moved.resources);

      const tuple = () =>
        sql<{
          tid: string;
          xid: string;
        }>`select ctid::text as tid, xmin::text as xid
        from ${table} where resource_id='nsg-a'`.execute(db);
      const beforeFreeze = await tuple();
      await sql`vacuum (freeze) ${table}`.execute(db);
      expect((await tuple()).rows).toEqual(beforeFreeze.rows);
      expect((await sameSnapshot("two")).resources).toBe(rewritten.resources);

      await db.transaction().execute(async (older) => {
        await sql`select pg_current_xact_id()`.execute(older);
        await sql`update ${table} set value=value where resource_id='nsg-a'`.execute(
          db,
        );
        const freshWithOlderTransaction = await sameSnapshot("two");
        expect(freshWithOlderTransaction).toEqual(rewritten);
        expect(Object.isFrozen(freshWithOlderTransaction.resources)).toBe(
          false,
        );
      });
      expect(Object.isFrozen((await sameSnapshot("two")).resources)).toBe(true);

      await sql`create role ${role}`.execute(root);
      await sql`grant usage on schema ${sql.id(schema)} to ${role}`.execute(db);
      await sql`grant select on environment,environment_member,network_observation,${other} to ${role}`.execute(
        db,
      );
      await sql`grant select (environment_id,kind,resource_id,arm_state,value) on ${table} to ${role}`.execute(
        db,
      );
      const restricted = () =>
        run.execute(async (trx) => {
          await sql`set local role ${role}`.execute(trx);
          return observe(trx, "two", true);
        });
      const fallback = await restricted();
      expect(fallback.resources).toEqual(rewritten.resources);
      expect(Object.isFrozen(fallback.resources)).toBe(false);
      await sql`grant select on ${table} to ${role}`.execute(db);
      const granted = await restricted();
      expect(granted.resources).toEqual(fallback.resources);
      expect((await restricted()).resources).toBe(granted.resources);
      for (const name of [relation, "environment"]) {
        const policed = sql.table(name);
        await run.execute(async (trx) => {
          await sql`set local role ${role}`.execute(trx);
          // Establish the MVCC snapshot before policy DDL and before either
          // target relation has been locked by the reader.
          await sql`select pg_current_snapshot()`.execute(trx);
          await db.transaction().execute(async (ddl) => {
            await sql`alter table ${policed} enable row level security`.execute(
              ddl,
            );
            await sql`create policy expiry on ${policed} for select to ${role}
            using (statement_timestamp() < current_setting('test.preview_expiry')::timestamptz)`.execute(
              ddl,
            );
          });
          await sql`select set_config('test.preview_expiry','infinity',true)`.execute(
            trx,
          );
          const visible = await observe(trx, "two", true);
          expect(visible).toEqual(await observe(trx, "two", false));
          expect(visible.resources).toHaveLength(3);
          expect(Object.isFrozen(visible.resources)).toBe(false);
          const locks = await sql<{
            relation: string;
          }>`select relation::regclass::text as relation
          from pg_catalog.pg_locks
          where pid=pg_backend_pid() and granted and mode='AccessShareLock'
            and relation in (${relation}::regclass,'environment'::regclass)
          order by 1`.execute(trx);
          expect(locks.rows).toEqual([
            { relation },
            { relation: "environment" },
          ]);
          await sql`select set_config('test.preview_expiry','-infinity',true)`.execute(
            trx,
          );
          const hidden = await observe(trx, "two", true);
          expect(hidden).toEqual(await observe(trx, "two", false));
          expect(hidden.resources).toHaveLength(0);
          expect(Object.isFrozen(hidden.resources)).toBe(false);
        });
        await sql`drop policy expiry on ${policed}`.execute(db);
        await sql`alter table ${policed} disable row level security`.execute(
          db,
        );
        const restored = await restricted();
        expect(restored).toEqual(granted);
        expect((await restricted()).resources).toBe(restored.resources);
      }
      await sql`revoke select (value),select on ${table} from ${role}`.execute(
        db,
      );
      await expect(restricted()).rejects.toThrow(/permission denied/i);

      await db.transaction().execute(async (trx) => {
        const uncached = await observe(trx, "two", true);
        expect(uncached).toEqual(rewritten);
        expect(Object.isFrozen(uncached.resources)).toBe(false);
      });

      const beforeDdl = await sameSnapshot("two");
      const beforeDdlTuple = await tuple();
      const replaceValue = async (trx: typeof db) => {
        await sql`alter table ${table} drop column value`.execute(trx);
        await sql`alter table ${table} add column value jsonb not null
        default '{"replacement":true}'::jsonb`.execute(trx);
      };

      const rollback = new Error("rollback projected column replacement");
      await expect(
        db.transaction().execute(async (trx) => {
          await replaceValue(trx);
          expect(
            (await observe(trx, "two", false)).resources[0]?.value,
          ).toEqual({ replacement: true });
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect((await sameSnapshot("two")).resources).toBe(beforeDdl.resources);

      await run.execute(async (trx) => {
        await sql`select pg_current_snapshot()`.execute(trx);
        await db.transaction().execute(replaceValue);
        const fresh = await observe(trx, "two", true);
        expect(fresh).toEqual(await observe(trx, "two", false));
        expect(fresh.resources).not.toBe(beforeDdl.resources);
        expect(fresh.resources[0]?.value).toEqual({ replacement: true });
      });
      expect((await tuple()).rows).toEqual(beforeDdlTuple.rows);
      const afterDdl = await sameSnapshot("two");
      expect((await sameSnapshot("two")).resources).toBe(afterDdl.resources);

      // The projection type is part of the key even when PostgreSQL can use
      // the same heap for a binary-compatible column type change.
      const file = () =>
        sql<{ file_id: string }>`select
      pg_relation_filenode(${relation}::regclass)::text as file_id`.execute(db);
      const beforeType = await file();
      await sql`alter table ${table} alter column resource_id type varchar`.execute(
        db,
      );
      expect((await file()).rows).toEqual(beforeType.rows);
      expect((await tuple()).rows).toEqual(beforeDdlTuple.rows);
      const changedType = await sameSnapshot("two");
      expect(changedType.resources).toEqual(afterDdl.resources);
      expect(changedType.resources).not.toBe(afterDdl.resources);
      expect((await sameSnapshot("two")).resources).toBe(changedType.resources);

      await sql`alter table ${table} alter column resource_id type varchar collate "C"`.execute(
        db,
      );
      const cSorted = await sameSnapshot("two");
      const cFile = await file();
      await sql`alter table ${table} alter column resource_id type varchar collate "POSIX"`.execute(
        db,
      );
      expect((await file()).rows).toEqual(cFile.rows);
      expect((await tuple()).rows).toEqual(beforeDdlTuple.rows);
      const posixSorted = await sameSnapshot("two");
      expect(posixSorted.resources).toEqual(cSorted.resources);
      expect(posixSorted.resources).not.toBe(cSorted.resources);
      expect((await sameSnapshot("two")).resources).toBe(posixSorted.resources);

      await sql`create table inherited_state (like ${table} including defaults)`.execute(
        db,
      );
      await sql`insert into inherited_state (environment_id,kind,resource_id,arm_state,value)
      values ('a','nsg','a-child',null,'{"managedNsgId":"a-child"}')`.execute(
        db,
      );
      // Force a miss, then attach the populated child after the old signature.
      await sql`update ${table} set value='{"changedBeforeMiss":true}'
      where resource_id='nsg-a'`.execute(db);
      let attached = false;
      const interleaved = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (!attached && Object.hasOwn(result.rows[0] ?? {}, "signature")) {
            attached = true;
            await sql`alter table inherited_state inherit ${table}`.execute(db);
          }
          return result;
        },
      });
      await interleaved
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          const loaded = await observe(trx, "two", true);
          expect(attached).toBe(true);
          expect(loaded).toEqual(await observe(trx, "two", false));
          expect(loaded.resources[0]?.resource_id).toBe("a-child");
          expect(Object.isFrozen(loaded.resources)).toBe(false);
        });
      expect(Object.isFrozen((await sameSnapshot("two")).resources)).toBe(
        false,
      );
      await sql`alter table inherited_state no inherit ${table}`.execute(db);
      const rootOnly = await sameSnapshot("two");
      expect(
        rootOnly.resources.some((row) => row.resource_id === "a-child"),
      ).toBe(false);
      expect((await sameSnapshot("two")).resources).toBe(rootOnly.resources);

      // An environment child can expose a previously excluded parent resource.
      await sql`create table inherited_environment (like environment)`.execute(
        db,
      );
      await sql`insert into inherited_environment values ('b','two','ARM')`.execute(
        db,
      );
      await sql`insert into ${table} (environment_id,kind,resource_id,arm_state,value)
      values ('b','nsg','only-child-environment',null,'{"managedNsgId":"only-child-environment"}')`.execute(
        db,
      );
      await run.execute(async (trx) => {
        await sql`select pg_current_snapshot()`.execute(trx);
        await sql`alter table inherited_environment inherit environment`.execute(
          db,
        );
        const eligibleBeforeAttach = await observe(trx, "two", true);
        expect(eligibleBeforeAttach).toEqual(await observe(trx, "two", false));
        expect(
          eligibleBeforeAttach.resources.some(
            (row) => row.resource_id === "only-child-environment",
          ),
        ).toBe(true);
        expect(Object.isFrozen(eligibleBeforeAttach.resources)).toBe(false);
      });
      await sql`alter table inherited_environment no inherit environment`.execute(
        db,
      );
      const detached = await sameSnapshot("two");
      expect(detached.resources).toEqual(rootOnly.resources);
      expect((await sameSnapshot("two")).resources).toBe(detached.resources);

      const {
        rows: [collations],
      } = await sql<{ icu: boolean }>`select exists(
      select from pg_catalog.pg_collation where oid=pg_catalog.to_regcollation('pg_catalog."und-x-icu"')
    ) as icu`.execute(db);
      if (collations?.icu) {
        await sql`insert into ${table} (environment_id,kind,resource_id,arm_state,value)
        values ('a','nsg','Z-sort',null,'{}'),('a','nsg','a-sort',null,'{}')`.execute(
          db,
        );
        const binary = await sameSnapshot("two");
        const ids = (state: typeof binary) =>
          state.resources
            .map((row) => row.resource_id)
            .filter((id) => id.endsWith("-sort"));
        expect(ids(binary)).toEqual(["Z-sort", "a-sort"]);
        await sql`alter table ${table} alter column resource_id type varchar
        collate pg_catalog."und-x-icu"`.execute(db);
        const locale = await sameSnapshot("two");
        expect(ids(locale)).toEqual(["a-sort", "Z-sort"]);
        expect((await sameSnapshot("two")).resources).toBe(locale.resources);
      }
    } finally {
      await db.destroy();
      await root.schema.dropSchema(schema).ifExists().cascade().execute();
      await sql`drop role if exists ${role}`.execute(root);
      await root.destroy();
    }
  },
  60000,
);

it.each(
  relations.flatMap((relation) =>
    [relation, "environment"].flatMap((table) =>
      (["cold", "warm"] as const).map(
        (temperature) => [relation, table, temperature] as const,
      ),
    ),
  ),
)(
  "reads the ordinary %s rows after a search_path rebind of %s on a %s read",
  async (relation, table, temperature) => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("Missing test database");
    const id = randomUUID().replaceAll("-", "");
    const base = "preview_base_" + id;
    const overlay = "preview_overlay_" + id;
    const root = openDatabase(url, "migrate");
    const address = new URL(url);
    address.searchParams.set(
      "options",
      "-c search_path=" + overlay + "," + base,
    );
    const db = openDatabase(address.href, "migrate");
    const reader = previewDeployedRowsReader(relation);
    const load = () =>
      db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute((trx) => reader(trx, "tenant"));
    try {
      await root.schema.createSchema(base).execute();
      await root.schema.createSchema(overlay).execute();
      await sql`create table ${sql.id(base, "environment")} (id text primary key, tenant_id text not null)`.execute(
        root,
      );
      await sql`create table ${sql.id(base, relation)} (
      environment_id text not null, resource_id text not null, arm_state jsonb,
      kind text not null, value jsonb not null
    )`.execute(root);
      await sql`insert into ${sql.id(base, "environment")} values ('a','tenant'),('b','other')`.execute(
        root,
      );
      await sql`insert into ${sql.id(base, relation)} values
      ('a','base-row',null,'nsg','{"origin":"base"}'),
      ('b','overlay-row',null,'nsg','{"origin":"overlay"}')`.execute(root);
      await sql`create table ${sql.id(overlay, "staging")} (like ${sql.id(base, table)})`.execute(
        root,
      );
      if (table === relation) {
        await sql`insert into ${sql.id(overlay, "staging")} values ('a','overlay-row',null,'nsg','{"origin":"overlay"}')`.execute(
          root,
        );
      } else {
        await sql`insert into ${sql.id(overlay, "staging")} values ('b','tenant')`.execute(
          root,
        );
      }
      if (temperature === "warm") {
        const retained = await load();
        expect(retained.map((row) => row.resource_id)).toEqual(["base-row"]);
        expect(await load()).toBe(retained);
      }

      let renamed = false;
      const interleaved = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (
            !renamed &&
            Object.hasOwn(result.rows[0] ?? {}, "kind_collation")
          ) {
            await sql`alter table ${sql.id(overlay, "staging")} rename to ${sql.id(table)}`.execute(
              root,
            );
            renamed = true;
          }
          return result;
        },
      });
      await interleaved
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          const actual = await reader(trx, "tenant");
          expect(renamed).toBe(true);
          const expected = await deployedRows(trx, "tenant", relation);
          expect(actual).toEqual(expected);
          expect(
            actual.map(({ resource_id, value }) => [resource_id, value]),
          ).toEqual([["overlay-row", { origin: "overlay" }]]);
          expect(Object.isFrozen(actual)).toBe(false);
          const {
            rows: [binding],
          } = await sql<{ schema: string; relation_schema: string }>`
        select current_schema() as schema,a.object_names[1] as relation_schema
        from pg_catalog.pg_identify_object_as_address(
          'pg_catalog.pg_class'::regclass,pg_catalog.to_regclass(${table}),0
        ) a`.execute(trx);
          expect(binding).toEqual({
            schema: overlay,
            relation_schema: overlay,
          });
        });
      const stable = await load();
      expect(stable.map((row) => row.resource_id)).toEqual(["overlay-row"]);
      expect(await load()).toBe(stable);
    } finally {
      await db.destroy();
      await root.schema.dropSchema(overlay).ifExists().cascade().execute();
      await root.schema.dropSchema(base).ifExists().cascade().execute();
      await root.destroy();
    }
  },
);

it.each(
  relations.flatMap((relation) =>
    (["cold", "warm"] as const).flatMap((temperature) =>
      (["relname", "kind_collation"] as const).map(
        (checkpoint) => [relation, temperature, checkpoint] as const,
      ),
    ),
  ),
)(
  "preserves the ordinary %s rows on a %s read when the schema is renamed after resolving %s",
  async (relation, temperature, checkpoint) => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("Missing test database");
    const id = randomUUID().replaceAll("-", "");
    const first = "preview_first_" + id;
    const second = "preview_second_" + id;
    const archived = "preview_archived_" + id;
    const root = openDatabase(url, "migrate");
    const address = new URL(url);
    address.searchParams.set(
      "options",
      "-c search_path=" + first + "," + second,
    );
    const db = openDatabase(address.href, "migrate");
    const read = previewDeployedRowsReader(relation);
    const load = () =>
      db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute((trx) => read(trx, "tenant"));
    try {
      for (const schema of [first, second]) {
        await root.schema.createSchema(schema).execute();
        await sql`create table ${sql.id(schema, "environment")} (id text, tenant_id text)`.execute(
          root,
        );
        await sql`create table ${sql.id(schema, relation)} (
          environment_id text, resource_id text, arm_state jsonb, kind text, value jsonb
        )`.execute(root);
        await sql`insert into ${sql.id(schema, "environment")} values ('a','tenant')`.execute(
          root,
        );
        await sql`insert into ${sql.id(schema, relation)} values ('a',${schema},null,'nsg','{}')`.execute(
          root,
        );
      }
      if (temperature === "warm") {
        const cached = await load();
        expect(cached.map((row) => row.resource_id)).toEqual([first]);
        expect(await load()).toBe(cached);
      }
      let renamed = false;
      const interleaved = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (!renamed && Object.hasOwn(result.rows[0] ?? {}, checkpoint)) {
            await sql`alter schema ${sql.id(first)} rename to ${sql.id(archived)}`.execute(
              root,
            );
            await sql`insert into ${sql.id(second, relation)} values ('a','later-row',null,'nsg','{}')`.execute(
              root,
            );
            renamed = true;
          }
          return result;
        },
      });
      await interleaved
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          const actual = await read(trx, "tenant");
          expect(renamed).toBe(true);
          expect(actual).toEqual(await deployedRows(trx, "tenant", relation));
          expect(actual.map((row) => row.resource_id)).toEqual([second]);
        });
      const stable = await load();
      expect(stable.map((row) => row.resource_id)).toEqual([
        "later-row",
        second,
      ]);
      expect(await load()).toBe(stable);
    } finally {
      await db.destroy();
      for (const schema of [first, archived, second]) {
        await root.schema.dropSchema(schema).ifExists().cascade().execute();
      }
      await root.destroy();
    }
  },
);
