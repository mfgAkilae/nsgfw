import { Kysely, PostgresDialect, sql, type Generated } from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import pg from "pg";
import * as instance from "./migrations/001-instance.js";
import * as sessions from "./migrations/002-sessions.js";
import * as ruleEdits from "./migrations/003-rule-edits.js";
import * as environments from "./migrations/004-environments.js";
import * as inventory from "./migrations/007-network-inventory.js";
import type { InventoryTables } from "./network-inventory.js";
export * from "./network-inventory.js";
export * from "./read-budget.js";
import type { EnvironmentTables } from "./environments.js";
export * from "./environments.js";
export * from "./job-queue.js";
import * as objects from "./migrations/005-objects.js";
import type { ObjectTables } from "./object-edits.js";
import * as ruleTable from "./migrations/006-rule-table.js";
import type { SessionTables } from "./sessions.js";
import type { RuleTables } from "./rule-tables.js";
export { refreshServiceTagCatalog } from "./service-tag-catalog.js";
export { ruleWorkspace } from "./rule-edits.js";
export {
  accessSession,
  endSession,
  replaceSession,
  startLogin,
  takeLogin,
  type Preferences,
} from "./sessions.js";

export interface Database
  extends
    SessionTables,
    RuleTables,
    EnvironmentTables,
    ObjectTables,
    InventoryTables {
  nsgfw_instance: { singleton: Generated<boolean>; id: Generated<string> };
  kysely_migration: { name: string; timestamp: string };
}

const migrations = {
  "001-instance": instance,
  "002-sessions": sessions,
  "003-rule-edits": ruleEdits,
  "004-environments": environments,
  "005-objects": objects,
  "006-rule-table": ruleTable,
  "007-network-inventory": inventory,
} satisfies Record<string, Migration>;

export function openDatabase(
  connectionString: string,
  mode: "runtime" | "migrate" = "runtime",
) {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: 3000,
    ...(mode === "runtime" && { statement_timeout: 3000, query_timeout: 4000 }),
  });
  // pg removes idle connections after an error. A later probe can reconnect.
  pool.on("error", () => {
    console.error("PostgreSQL closed an idle connection.");
  });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

export async function migrate(db: Kysely<Database>): Promise<void> {
  const { schema } = await db
    .selectNoFrom(sql<string | null>`current_schema()`.as("schema"))
    .executeTakeFirstOrThrow();
  if (!schema) throw new Error("No writable migration schema configured.");

  const migrator = new Migrator({
    db,
    migrationTableSchema: schema,
    provider: { getMigrations: () => Promise.resolve(migrations) },
  });
  const { error } = await migrator.migrateToLatest();
  if (error !== undefined)
    throw new Error("Database migration failed.", { cause: error });
}

// Runtime credentials only need SELECT on the ledger. Additional migrations are
// additive so the previous app revision remains ready during a rolling upgrade.
export async function hasRequiredSchema(
  db: Kysely<Database>,
): Promise<boolean> {
  const required = Object.keys(migrations);
  try {
    const applied = await db
      .selectFrom("kysely_migration")
      .select("name")
      .where("name", "in", required)
      .execute();
    return applied.length === required.length;
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === "42P01")
      return false;
    throw error;
  }
}
