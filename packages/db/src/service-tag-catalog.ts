import { auditTransaction } from "./audit-log.js";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import type { ServiceTag } from "./object-edits.js";

interface ServiceTagSource {
  regions(subscription: string): Promise<string[]>;
  tags(subscription: string, region: string): Promise<ServiceTag[]>;
}
export async function refreshServiceTagCatalog(
  db: Kysely<Database>,
  subscriptions: readonly string[],
  azure: ServiceTagSource,
  now = new Date(),
  scopeVerified = true,
  tenantId?: string,
) {
  const regions = new Map<string, string[]>();
  const failures: unknown[] = [];
  for (const subscription of new Set(subscriptions)) {
    try {
      for (const region of await azure.regions(subscription)) {
        const sources = regions.get(region) ?? [];
        sources.push(subscription);
        regions.set(region, sources);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  const cached = await db
    .selectFrom("service_tag_catalog")
    .select(["region", "refreshed_at"])
    .execute();
  for (const [region, sources] of regions) {
    const date = cached.find((row) => row.region === region)?.refreshed_at;
    if (
      date &&
      date.toISOString().slice(0, 10) === now.toISOString().slice(0, 10)
    )
      continue;
    let refreshed = false;
    for (const subscription of sources) {
      try {
        const tags = await azure.tags(subscription, region);
        const snapshot = {
          region,
          tags: JSON.stringify(tags),
          names: tags.map((t) => t.name),
          refreshed_at: now,
        };
        await auditTransaction(db, async (trx, record) => {
          await sql`select pg_advisory_xact_lock(1314080583,hashtext(${region}))`.execute(
            trx,
          );
          const prior = await trx
            .selectFrom("service_tag_catalog")
            .select([
              sql<boolean>`tags is distinct from ${snapshot.tags}::jsonb`.as(
                "changed",
              ),
            ])
            .where("region", "=", region)
            .executeTakeFirst();
          const written = await trx
            .insertInto("service_tag_catalog")
            .values(snapshot)
            .onConflict((oc) =>
              oc
                .column("region")
                .doUpdateSet(snapshot)
                .where("service_tag_catalog.refreshed_at", "<", now),
            )
            .returning("region")
            .executeTakeFirst();
          if (written && tenantId && (!prior || prior.changed))
            record({
              tenantId,
              actorId: "nsgfw",
              actor: "nsgfw",
              kind: "automatic",
              action: "refreshServiceTags",
              subject: region,
              reason: "Regional service tag catalog changed",
              result: "success",
              scopes: ["instance"],
            });
        });
        refreshed = true;
        break;
      } catch {
        /* Another in-scope subscription in this region may have Reader access. */
      }
    }
    if (!refreshed)
      failures.push(new Error("Regional service tags unavailable: " + region));
  }
  if (failures.length)
    throw new AggregateError(failures, "Incomplete service tag refresh.");
  if (!scopeVerified) return;
  // Remove retired regions only after a complete inventory and successful reads.
  const retired = cached
    .filter((row) => !regions.has(row.region))
    .map((row) => row.region);
  if (retired.length)
    await auditTransaction(db, async (trx, record) => {
      const removed = await trx
        .deleteFrom("service_tag_catalog")
        .where("region", "in", retired)
        .where("refreshed_at", "<=", now)
        .returning("region")
        .execute();
      if (tenantId && removed.length)
        record({
          tenantId,
          actorId: "nsgfw",
          actor: "nsgfw",
          kind: "automatic",
          action: "retireServiceTags",
          subject: removed
            .map((r) => r.region)
            .sort()
            .join(", "),
          reason: "Regions left the monitored subscriptions",
          result: "success",
          scopes: ["instance"],
        });
    });
}
