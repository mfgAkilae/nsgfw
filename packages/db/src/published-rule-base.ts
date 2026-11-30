import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { baseline, canReadManagedPins } from "./version-values.js";

type Db = Kysely<Database>;
export type PublishedRuleBase = Awaited<ReturnType<typeof baseline>>;

async function identity(db: Db, tenant: string, version: number) {
  if (!db.isTransaction) return;
  const {
    rows: [relation],
  } = await sql<{ namespace: string; oid: string }>`select
    n.nspname as namespace, b.oid::text as oid
    from pg_catalog.pg_class b
    join pg_catalog.pg_namespace n on n.oid=b.relnamespace
    join pg_catalog.pg_class g on g.relnamespace=n.oid and g.relname='rule_base_generation'
    join pg_catalog.pg_class i on i.relnamespace=n.oid and i.relname='nsgfw_instance'
    join pg_catalog.pg_class r on r.relnamespace=n.oid and r.relname='instance_recovery'
    where b.oid=pg_catalog.to_regclass('rule_base_value') and b.relkind='r'
      and b.relpersistence='p' and g.relkind='r' and g.relpersistence='p'
      and pg_catalog.has_table_privilege(g.oid,'SELECT')
      and pg_catalog.has_column_privilege(i.oid,'id','SELECT')
      and pg_catalog.has_table_privilege(r.oid,'SELECT')`.execute(db);
  if (!relation) return;
  // Resolve the normal query's relation and acquire its AccessShare lock
  // with the same read privileges, including legacy column-level grants.
  await sql`select kind,id,value,first_version,end_version
    from rule_base_value limit 0`.execute(db);
  const marker = sql.id(relation.namespace, "rule_base_generation");
  const instance = sql.id(relation.namespace, "nsgfw_instance");
  const recovery = sql.id(relation.namespace, "instance_recovery");
  const { rows } = await sql<{
    key: string;
  }>`select pg_catalog.jsonb_build_array(
    pg_catalog.current_database(),current_user,pg_catalog.pg_postmaster_start_time(),
    ${relation.namespace}::text,${relation.oid}::text,pg_catalog.pg_relation_filenode(${relation.oid}::oid::regclass),
    i.id,r.handled_markers,g.stamp,${canReadManagedPins}
  )::text as key
  from ${marker} g cross join ${instance} i cross join ${recovery} r
  where pg_catalog.to_regclass('rule_base_value')::oid::text=${relation.oid}
    and exists(select from pg_catalog.pg_trigger t join pg_catalog.pg_proc p on p.oid=t.tgfoid
      where t.tgrelid=${relation.oid}::oid and t.tgname='stamp_rule_base'
        and t.tgenabled in ('O','A') and p.proname='stamp_rule_base'
        and p.pronamespace=(select relnamespace from pg_catalog.pg_class where oid=t.tgrelid))
    and current_setting('session_replication_role') <> 'replica'
    and not exists(select from unnest(array['kind','id','value','first_version','end_version']) col
      where not pg_catalog.has_column_privilege(${relation.oid}::oid,col,'SELECT'))
    and not pg_catalog.row_security_active(${relation.oid}::oid::regclass)
    and r.since is null and not r.check_pending and not r.identity_pending
    and (g.writer is null or g.writer is distinct from pg_catalog.pg_current_xact_id_if_assigned())`.execute(
    db,
  );
  if (rows[0]) return JSON.stringify([tenant, version, rows[0].key]);
}

function withinBudget(value: unknown, budget: { remaining: number }): boolean {
  budget.remaining -= 32 + (typeof value === "string" ? value.length * 2 : 0);
  if (budget.remaining < 0) return false;
  if (value === null || typeof value !== "object") return true;
  for (const child of Object.values(value))
    if (!withinBudget(child, budget)) return false;
  return true;
}

export function freezeRuleBaseValue(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeRuleBaseValue(child);
  Object.freeze(value);
}

const retainedBases = new WeakSet<PublishedRuleBase>();

export function isRetainedRuleBase(base: PublishedRuleBase) {
  return retainedBases.has(base);
}

/** Retain one published base. Every caller checks its own transaction identity. */
export function publishedRuleBaseReader() {
  let retained: { key: string; base: PublishedRuleBase } | undefined;
  let expiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(expiry);
    expiry = undefined;
    retained = undefined;
  }
  return async (
    db: Db,
    tenant: string,
    version: number,
  ): Promise<PublishedRuleBase> => {
    const key = await identity(db, tenant, version);
    if (key && retained?.key === key) return retained.base;
    const base = await baseline(db, version);
    // Read-committed callers may have crossed a concurrent table change during
    // the load. Publish only when both statements observed the same stamp.
    if (key && key === (await identity(db, tenant, version))) {
      if (retained?.key === key) return retained.base;
      // Canonical values are JSON. The bound includes their strings and entries.
      // A value exceeding the limit is returned unmodified and never retained.
      if (withinBudget(base, { remaining: 64 * 1024 * 1024 })) {
        freezeRuleBaseValue(base);
        retainedBases.add(base);
        clear();
        retained = { key, base };
        expiry = setTimeout(clear, 60_000).unref();
      }
    }
    return base;
  };
}
