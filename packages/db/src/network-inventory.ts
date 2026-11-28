import { auditTransaction } from "./audit-log.js";
import { sql, type JSONColumnType, type Kysely } from "kysely";
import type {
  InventoryState,
  NetworkObservation,
  ZoneOverview,
} from "@nsgfw/model/inventory";
import type { Database } from "./index.js";

export interface InventoryTables {
  network_observation: {
    environment_id: string;
    attempted_at: Date;
    next_read_at: Date;
    complete: boolean;
    observed_at: Date | null;
    snapshot: JSONColumnType<
      NetworkObservation | null,
      string | null,
      string | null
    >;
  };
}
// A committed Environment with no observation is itself a durable onboarding request.
// This also picks up Environments created before the inventory migration.
export function dueNetworkReads(db: Kysely<Database>) {
  return db
    .selectFrom("environment")
    .leftJoin("network_observation", "environment_id", "environment.id")
    .select(["environment.id", "tenant_id"])
    .where((eb) =>
      eb.or([
        eb("next_read_at", "is", null),
        eb("next_read_at", "<=", sql<Date>`now()`),
        // A previous replica can finish a legacy read after the migration's initial sweep.
        sql<boolean>`complete and not (snapshot ? 'naming')`,
      ]),
    )
    .orderBy("next_read_at", (ob) => ob.asc().nullsFirst())
    .orderBy("environment.id")
    .execute();
}

export async function saveNetworkRead(
  db: Kysely<Database>,
  envId: string,
  revision: number,
  snapshot: NetworkObservation | null,
) {
  return auditTransaction(db, async (trx, record) => {
    const env = await trx
      .selectFrom("environment")
      .select(["revision", "tenant_id", "name"])
      .where("id", "=", envId)
      .forUpdate()
      .executeTakeFirst();
    if (!env || env.revision !== revision) return; // Membership changed during I/O. The next sweep retries.
    const now = sql<Date>`clock_timestamp()`;
    const attempt = {
      attempted_at: now,
      complete: snapshot !== null,
      next_read_at: snapshot
        ? sql<Date>`now() + interval '24 hours'`
        : sql<Date>`now() + interval '5 minutes'`,
    };
    const observed = snapshot
      ? { snapshot: JSON.stringify(snapshot), observed_at: now }
      : {};
    const previous = await trx
      .selectFrom("network_observation")
      .select([
        "complete",
        sql<boolean>`snapshot is distinct from ${observed.snapshot ?? null}::jsonb`.as(
          "changed",
        ),
      ])
      .where("environment_id", "=", envId)
      .executeTakeFirst();
    if (
      !previous ||
      previous.complete !== (snapshot !== null) ||
      (snapshot && previous.changed)
    ) {
      record({
        tenantId: env.tenant_id,
        actorId: "nsgfw",
        actor: "nsgfw",
        kind: "automatic",
        action: "observeNetwork",
        subject: env.name + " [" + envId + "]",
        reason: "Network inventory observation changed",
        result: snapshot ? "complete" : "incomplete",
        scopes: ["environment:" + envId],
      });
    }
    await trx
      .insertInto("network_observation")
      .values({ environment_id: envId, ...attempt, ...observed })
      .onConflict((c) =>
        c.column("environment_id").doUpdateSet({ ...attempt, ...observed }),
      )
      .execute();
  });
}

function inventoryRows(db: Kysely<Database>, tenantId: string) {
  return db
    .selectFrom("environment")
    .leftJoin("network_observation", "environment_id", "environment.id")
    .where("tenant_id", "=", tenantId)
    .select([
      "environment.id",
      "environment.name",
      "complete",
      "observed_at",
      "attempted_at",
      "snapshot",
    ])
    .orderBy("name")
    .orderBy("environment.id");
}
function state(row: {
  id: string;
  name: string;
  complete: boolean | null;
  observed_at: Date | null;
  attempted_at: Date | null;
}): InventoryState {
  return {
    environmentId: row.id,
    environmentName: row.name,
    status:
      row.complete === null
        ? "pending"
        : row.complete
          ? "complete"
          : "incomplete",
    observedAt: row.observed_at?.toISOString() ?? null,
    attemptedAt: row.attempted_at?.toISOString() ?? null,
  };
}
export async function observedNetwork(
  db: Kysely<Database>,
  tenantId: string,
  environmentId: string,
) {
  const row = await inventoryRows(db, tenantId)
    .where("environment.id", "=", environmentId)
    .executeTakeFirst();
  return row && { ...state(row), snapshot: row.snapshot };
}
export async function zoneOverview(
  db: Kysely<Database>,
  tenantId: string,
  ownSubnets: readonly string[] = [],
): Promise<ZoneOverview[]> {
  const rows = await inventoryRows(db, tenantId).execute();
  const committed = await db
    .selectFrom("rule_base_value")
    .select("value")
    .where("kind", "=", "zone")
    .where("end_version", "is", null)
    .execute();
  const zones = new Map(
    committed.map(({ value }) => [
      String(value.environmentId) + ":" + String(value.subnetId).toLowerCase(),
      String(value.name),
    ]),
  );
  const excluded = new Set(ownSubnets.map((id) => id.toLowerCase()));
  return rows.map((row) => ({
    ...state(row),
    subnets: (row.snapshot?.subnets ?? []).map((s) => {
      const zoneName = zones.get(row.id + ":" + s.id.toLowerCase()) ?? null;
      const reasons =
        excluded.has(s.id.toLowerCase()) &&
        !s.reasons.some((r) => r.code === "toolSubnet")
          ? [...s.reasons, { code: "toolSubnet" as const, evidence: s.id }]
          : s.reasons;
      return {
        ...s,
        zoneName,
        reasons,
        classification:
          zoneName !== null
            ? "zone"
            : reasons.length
              ? "notOnboardable"
              : "notZone",
      };
    }),
  }));
}
