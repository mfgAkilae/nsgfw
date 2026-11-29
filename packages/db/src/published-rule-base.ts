import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { baseline } from "./version-values.js";

type Db = Kysely<Database>;
type Base = Awaited<ReturnType<typeof baseline>>;

async function identity(db: Db, tenant: string, version: number) {
  const access = await sql<{ allowed: boolean }>`select
    has_table_privilege(to_regclass('rule_base_generation'),'SELECT') and
    has_table_privilege('rule_base_value','SELECT') and
    not row_security_active('rule_base_value') and
    has_column_privilege('nsgfw_instance','id','SELECT') and
    has_table_privilege('instance_recovery','SELECT') as allowed`.execute(db);
  if (!access.rows[0]?.allowed) return;
  const { rows } = await sql<{ key: string }>`select jsonb_build_array(
    current_database(),current_schema(),current_user,pg_postmaster_start_time(),
    pg_relation_filenode('rule_base_value'),i.id,r.handled_markers,g.stamp
  )::text as key
  from rule_base_generation g cross join nsgfw_instance i cross join instance_recovery r
  where r.since is null and not r.check_pending and not r.identity_pending`.execute(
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

function freeze(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

/** Retain one published base. Every caller checks its own transaction identity. */
export function publishedRuleBaseReader() {
  let retained: { key: string; base: Base } | undefined;
  let expiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(expiry);
    expiry = undefined;
    retained = undefined;
  }
  return async (db: Db, tenant: string, version: number): Promise<Base> => {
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
        freeze(base);
        clear();
        retained = { key, base };
        expiry = setTimeout(clear, 60_000).unref();
      }
    }
    return base;
  };
}
