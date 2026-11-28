import type { Zone } from "@nsgfw/model";
import { hasRole, scopePath } from "@nsgfw/model/access";
import { scopeNodes, sessionGrants, type AccessActor } from "./access.js";
import { retiredZones } from "./retired-zones.js";
import { versionEntities } from "./version-values.js";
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
// Match observed ARM IDs case-insensitively. Reserve unreadable managed subnets
// too, so they cannot reappear as onboarding candidates.
function overviewSubnets(
  observed: NetworkObservation["subnets"],
  zones: {
    value: Zone;
    readable: boolean;
    retired: boolean;
    canRemove: boolean;
  }[],
  canSeeCandidate: (vnetId: string) => boolean,
): ZoneOverview["subnets"] {
  const remaining = new Map(observed.map((s) => [s.id.toLowerCase(), s]));
  const result: ZoneOverview["subnets"] = [];
  for (const { value, readable, retired, canRemove } of zones) {
    const key = value.subnetId.toLowerCase();
    const subnet = remaining.get(key);
    remaining.delete(key);
    if (!readable) continue;
    const pinned = {
      id: value.subnetId,
      name: subnet?.name ?? value.subnetId.split("/").at(-1) ?? value.subnetId,
      vnetId: value.vnetId,
      prefixes: value.prefixes,
      reasons: [],
    };
    if (retired)
      result.push({
        ...pinned,
        classification: "retired",
        managedNsgId: value.managedNsgId,
        zoneId: null,
        zoneName: null,
      });
    else
      result.push({
        ...(subnet ?? pinned),
        classification: "zone",
        zoneId: value.id,
        zoneName: value.name,
        ...(canRemove && { canRemove }),
      });
  }
  for (const s of remaining.values()) {
    if (canSeeCandidate(s.vnetId))
      result.push({
        ...s,
        classification: s.reasons.length ? "notOnboardable" : "notZone",
        zoneId: null,
        zoneName: null,
      });
  }
  return result;
}

export function zoneOverview(
  db: Kysely<Database>,
  tenantId: string,
  actor: AccessActor,
) {
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const grants = await sessionGrants(trx, tenantId, actor, "snapshot");
      const nodes = await scopeNodes(trx, tenantId);
      const rows = await inventoryRows(trx, tenantId).execute();
      const head = await trx
        .selectFrom("rule_base_version")
        .select("number")
        .orderBy("number", "desc")
        .executeTakeFirstOrThrow();
      const committed = await versionEntities(trx, head.number)
        .where("kind", "=", "zone")
        .execute();
      const managed = [
        ...committed.flatMap((z) =>
          z.kind === "zone" ? [{ value: z.value, retired: false }] : [],
        ),
        ...(await retiredZones(trx, tenantId, head.number)).map((value) => ({
          value,
          retired: true,
        })),
      ];
      return rows.flatMap((row) => {
        const environment = ["instance", "environment:" + row.id];
        const zones = managed.flatMap(({ value, retired }) => {
          if (value.environmentId !== row.id) return [];
          const path = scopePath(
            nodes,
            retired ? "vnet:" + value.vnetId.toLowerCase() : "zone:" + value.id,
          );
          const parents = path.includes("environment:" + row.id)
            ? path
            : environment;
          return [
            {
              value,
              retired,
              readable: hasRole(grants, "viewer", parents),
              canRemove: !retired && hasRole(grants, "editor", parents),
            },
          ];
        });
        const subnets = overviewSubnets(
          row.snapshot?.subnets ?? [],
          zones,
          (vnetId) => {
            const path = scopePath(nodes, "vnet:" + vnetId.toLowerCase());
            return hasRole(
              grants,
              "editor",
              path.includes("environment:" + row.id) ? path : environment,
            );
          },
        );
        return subnets.length || hasRole(grants, "viewer", environment)
          ? [{ ...state(row), subnets }]
          : [];
      });
    });
}
