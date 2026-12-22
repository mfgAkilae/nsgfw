import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  FileMigrationProvider,
  Migrator,
  type Migration,
} from "kysely/migration";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { migrate, openDatabase } from "../src/index.js";
import { publishedRuleBaseReader } from "../src/published-rule-base.js";
import { publishedCatalogRules } from "../src/rule-base-validation.js";
import {
  editScopes,
  publishedEditScopeResolver,
} from "../src/edit-audit-scopes.js";
import { anyService, type Rule } from "@nsgfw/model";

it("rechecks version, current database visibility and transactional changes before reusing a base", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing test database");
  const schema = "base_cache_" + randomUUID().replaceAll("-", "");
  const role = sql.id(schema + "_reader");
  const shadow = sql.id(schema + "_shadow");
  const root = openDatabase(url, "migrate");
  const address = new URL(url);
  address.searchParams.set("options", "-c search_path=" + schema);
  const db = openDatabase(address.href, "migrate");
  try {
    await root.schema.createSchema(schema).execute();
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
    const upgraded = await previous.migrateTo("039-folder-history");
    if (upgraded.error)
      throw new Error("Migration through 039 failed", {
        cause: upgraded.error,
      });
    await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false,identity_pending=false`.execute(
      db,
    );
    await sql`insert into rule_base_value(kind,id,first_version,value)
      values('zone','a',0,'{"id":"a","environmentId":"previous"}')`.execute(db);
    await sql`insert into rule_base_value(kind,id,first_version,value)
      select 'rule','r'||n,0,jsonb_build_object('id','r'||n) from generate_series(1,10000) n`.execute(
      db,
    );
    await sql`create role ${role}`.execute(db);
    await sql`grant usage on schema ${sql.id(schema)} to ${role}`.execute(db);
    await sql`grant select on rule_base_value,instance_recovery to ${role}`.execute(
      db,
    );
    await sql`grant select(id) on nsgfw_instance to ${role}`.execute(db);
    const read = publishedRuleBaseReader();
    const fresh = (version: number, tenant = "tenant") =>
      db.transaction().execute((trx) => read(trx, tenant, version));
    expect(Object.isFrozen(await fresh(0))).toBe(false);
    const ledger = () =>
      db
        .selectFrom("kysely_migration")
        .selectAll()
        .orderBy("timestamp")
        .orderBy(sql`name collate "C"`)
        .execute();
    const beforeUpgrade = await ledger();
    await migrate(db);
    const afterUpgrade = await ledger();
    expect(afterUpgrade.slice(0, beforeUpgrade.length)).toEqual(beforeUpgrade);
    expect(
      afterUpgrade.slice(beforeUpgrade.length).map(({ name }) => name),
    ).toEqual([
      "039a-rule-base-generation",
      "039b-external-asg",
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
    const restricted = (version: number) =>
      db.transaction().execute(async (trx) => {
        await sql`set local role ${role}`.execute(trx);
        return read(trx, "tenant", version);
      });
    const restrictedOld = await restricted(0);
    expect(restrictedOld.rules).toHaveLength(10000);
    expect(await restricted(0)).toBe(restrictedOld);
    await db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      expect(await read(trx, "tenant", 0)).toBe(restrictedOld);
      const locks = await sql<{ mode: string }>`select mode from pg_locks
        where pid=pg_backend_pid() and relation='rule_base_value'::regclass and granted`.execute(
        trx,
      );
      expect(locks.rows).toContainEqual({ mode: "AccessShareLock" });
    });
    const old = await fresh(0);
    expect(await fresh(0)).toBe(old);
    expect(Object.isFrozen(old.zones[0])).toBe(true);
    // The retained historical fixture deliberately lacks required Zone fields.
    expect(publishedCatalogRules(old)).toBeUndefined();
    expect(await fresh(0, "other-tenant")).not.toBe(old);
    await db.transaction().execute(async (trx) => {
      await sql`insert into rule_base_version values (1)`.execute(trx);
      await sql`update rule_base_value set end_version=1 where id='a'`.execute(
        trx,
      );
      await sql`insert into rule_base_value(kind,id,first_version,value)
        values('zone','a',1,'{"id":"a","environmentId":"next"}')`.execute(trx);
    });
    const next = await fresh(1);
    expect(next.zones[0]?.environmentId).toBe("next");
    expect((await fresh(0)).zones[0]?.environmentId).toBe("previous");

    // Prime the same version before changing its scopes directly.
    expect((await fresh(1)).zones[0]?.environmentId).toBe("next");
    await sql`update rule_base_value set value=jsonb_set(value,'{environmentId}','"moved"')
      where id='a' and first_version=1`.execute(db);
    expect((await fresh(1)).zones[0]?.environmentId).toBe("moved");

    const snapshotValue = await db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (trx) => {
        const first = await read(trx, "tenant", 1);
        await sql`update rule_base_value set value=jsonb_set(value,'{environmentId}','"committed"')
        where id='a' and first_version=1`.execute(db);
        expect(await read(trx, "tenant", 1)).toBe(first);
        return first;
      });
    const committed = await fresh(1);
    expect(committed.zones[0]?.environmentId).toBe("committed");
    expect(committed).not.toBe(snapshotValue);
    await expect(
      db.transaction().execute(async (trx) => {
        let stamp: string | undefined;
        for (const environment of ["uncommitted", "later"]) {
          await sql`update rule_base_value set value=jsonb_set(value,'{environmentId}',to_jsonb(${environment}::text))
          where id='a' and first_version=1`.execute(trx);
          expect((await read(trx, "tenant", 1)).zones[0]?.environmentId).toBe(
            environment,
          );
          const current = (
            await sql<{
              stamp: string;
            }>`select stamp from rule_base_generation`.execute(trx)
          ).rows[0]?.stamp;
          if (stamp) expect(current).toBe(stamp);
          stamp = current;
        }
        throw Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await fresh(1)).toBe(committed);
    await sql`create schema ${shadow}`.execute(db);
    await db.transaction().execute(async (trx) => {
      await sql`create table ${sql.id(schema + "_shadow", "rule_base_generation")} (wrong int)`.execute(
        trx,
      );
      await sql`set local search_path to ${shadow},${sql.id(schema)}`.execute(
        trx,
      );
      expect(await read(trx, "tenant", 1)).toBe(committed);
      await sql`create table ${sql.id(schema + "_shadow", "rule_base_value")} (like ${sql.id(schema, "rule_base_value")})`.execute(
        trx,
      );
      await sql`insert into rule_base_value(kind,id,first_version,value)
        values('zone','shadow',1,'{"id":"shadow"}')`.execute(trx);
      expect((await read(trx, "tenant", 1)).zones.map((z) => z.id)).toEqual([
        "shadow",
      ]);
    });

    // A restricted role may read the table but never inherit another role's rows.
    await sql`create policy only_one_rule on rule_base_value for select to ${role} using (id='r1')`.execute(
      db,
    );
    await sql`alter table rule_base_value enable row level security`.execute(
      db,
    );
    await db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      const visible = await read(trx, "tenant", 1);
      expect(visible.zones).toEqual([]);
      expect(visible.rules.map((r) => r.id)).toEqual(["r1"]);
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
    expect((await fresh(1)).zones[0]?.environmentId).toBe("current");
    await sql`revoke select on rule_base_generation,rule_base_value from ${role}`.execute(
      db,
    );
    await sql`grant select(kind,id,value,first_version,end_version) on rule_base_value to ${role}`.execute(
      db,
    );
    await db.transaction().execute(async (trx) => {
      await sql`set local role ${role}`.execute(trx);
      const fallback = await read(trx, "tenant", 1);
      expect(fallback.zones[0]?.environmentId).toBe("current");
      expect(await read(trx, "tenant", 1)).not.toBe(fallback);
      expect(publishedEditScopeResolver(fallback, undefined)).toBeUndefined();
    });
    const zone = {
      id: "a",
      environmentId: "current",
      subnetId: "subnet",
      vnetId: "vnet",
      prefixes: ["10.0.0.0/24"],
      settings: { extraPrefixes: [] },
    };
    await sql`update rule_base_value set value=${JSON.stringify(zone)}::jsonb where id='a' and first_version=1`.execute(
      db,
    );
    await sql`insert into rule_base_value(kind,id,first_version,value)
      values ('address','host',1,'{"id":"host","kind":"ip","address":"10.0.0.12"}')`.execute(
      db,
    );
    const base = await fresh(1);
    const rule: Rule = {
      id: "scope-rule",
      name: "Scope rule",
      enabled: true,
      action: "allow",
      source: ["host"],
      destination: ["missing-historical-ref"],
      service: [anyService.id],
      owner: { kind: "user", id: "editor" },
      comment: "",
      ticketReference: "",
    };
    const facts = (prefix: string) => ({
      outsideZonePrefixes: [],
      applicationGatewayV2SubnetIds: [],
      subnets: [{ id: "subnet", vnetId: "vnet", prefixes: [prefix] }],
    });
    const original = facts("10.0.0.0/24");
    const resolver = publishedEditScopeResolver(base, original);
    expect(resolver?.([rule])).toEqual(editScopes(base, [rule], original));
    expect(resolver?.([rule])).toEqual([
      "zone:a",
      "vnet:vnet",
      "environment:current",
    ]);
    expect(publishedEditScopeResolver(base, facts("10.0.0.0/24"))).toBe(
      resolver,
    );
    const moved = facts("10.1.0.0/24");
    expect(publishedEditScopeResolver(base, moved)?.([rule])).toEqual([]);
    expect(publishedEditScopeResolver(base, original)).not.toBe(resolver);
  } finally {
    await db.destroy();
    await root.schema
      .dropSchema(schema + "_shadow")
      .ifExists()
      .cascade()
      .execute();
    await root.schema.dropSchema(schema).ifExists().cascade().execute();
    await sql`drop role if exists ${role}`.execute(root);
    await root.destroy();
  }
});

it("serializes publication around truncate-and-refill without a lock cycle", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing test database");
  const schema = "base_lock_" + randomUUID().replaceAll("-", "");
  const root = openDatabase(url, "migrate");
  const address = new URL(url);
  address.searchParams.set("options", "-c search_path=" + schema);
  const db = openDatabase(address.href, "migrate");

  try {
    await root.schema.createSchema(schema).execute();
    await migrate(db);
    await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false`.execute(
      db,
    );
    const read = publishedRuleBaseReader();
    const fresh = () =>
      db.transaction().execute((trx) => read(trx, "tenant", 0));

    for (const refillFirst of [false, true]) {
      const maintenance = await db.startTransaction().execute();
      const publisher = await db.startTransaction().execute();
      const refill = () =>
        sql`insert into rule_base_value(kind,id,first_version,value)
        values ('rule','refilled',0,'{"id":"refilled"}')`.execute(maintenance);
      let publication: Promise<unknown> | undefined;
      try {
        await sql`set local statement_timeout='5s'`.execute(maintenance);
        await sql`set local statement_timeout='5s'`.execute(publisher);
        await sql`truncate table rule_base_value`.execute(maintenance);
        if (refillFirst) await refill();
        const backend = await sql<{
          pid: number;
        }>`select pg_backend_pid() as pid`.execute(publisher);
        const pid = backend.rows[0]?.pid;
        if (!pid) throw new Error("Publication session did not return a PID");
        // This is the same advisory lock taken by the BEFORE version_commit trigger.
        publication = (async () => {
          await sql`select pg_advisory_xact_lock(1314080582,69)`.execute(
            publisher,
          );
          await sql`insert into rule_base_value(kind,id,first_version,value)
            values ('rule',${refillFirst ? "after-refill" : "after-rollback"},0,
              jsonb_build_object('id',${refillFirst ? "after-refill" : "after-rollback"}::text))`.execute(
            publisher,
          );
          await publisher.commit().execute();
        })();
        // Attach a handler even if the regression makes the publisher a deadlock victim.
        void publication.catch(() => undefined);
        await expect
          .poll(async () => {
            const result = await sql<{
              waiting: boolean;
            }>`select pg_backend_pid()=any(pg_blocking_pids(${pid})) as waiting`.execute(
              maintenance,
            );
            return result.rows[0]?.waiting;
          })
          .toBe(true);

        if (refillFirst) {
          await sql`update rule_base_value set value=value where id='refilled'`.execute(
            maintenance,
          );
          await maintenance.commit().execute();
        } else {
          await expect(refill()).rejects.toMatchObject({ code: "40001" });
          await maintenance.rollback().execute();
        }
        await publication;
      } finally {
        if (!maintenance.isCommitted && !maintenance.isRolledBack)
          await maintenance.rollback().execute();
        await publication?.catch(() => undefined);
        if (!publisher.isCommitted && !publisher.isRolledBack)
          await publisher.rollback().execute();
      }

      const base = await fresh();
      expect(base.rules.map((rule) => rule.id)).toEqual(
        refillFirst ? ["after-refill", "refilled"] : ["after-rollback"],
      );
      expect(await fresh()).toBe(base);
    }
  } finally {
    await db.destroy();
    await root.schema.dropSchema(schema).ifExists().cascade().execute();
    await root.destroy();
  }
});
