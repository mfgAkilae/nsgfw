import { createHash } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { FlowData } from "@nsgfw/model";
import type { Database } from "./index.js";

export async function cachedZoneFlows(
  db: Kysely<Database>,
  scope: readonly string[],
  read: () => Promise<FlowData>,
): Promise<FlowData> {
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  return db.transaction().execute(async (trx) => {
    const hit = await sql<{
      result: FlowData;
    }>`select result from zone_flow_cache where cache_key=${key} and expires_at>clock_timestamp()`.execute(
      trx,
    );
    if (hit.rows[0]) return hit.rows[0].result;
    const {
      rows: [permit],
    } = await sql<{
      ok: boolean;
    }>`select pg_try_advisory_xact_lock(1314080591,hashtext(${key})) as ok`.execute(
      trx,
    );
    if (!permit?.ok) return { status: "busy" };
    // A previous transaction can publish between the initial lookup and our lock.
    const existing = await sql<{
      result: FlowData;
    }>`select result from zone_flow_cache where cache_key=${key} and expires_at>clock_timestamp()`.execute(
      trx,
    );
    if (existing.rows[0]) return existing.rows[0].result;
    const result = await withFlowQuerySlot(trx, read);
    if (!result) return { status: "busy" };
    await sql`delete from zone_flow_cache where expires_at<=clock_timestamp()`.execute(
      trx,
    );
    if (result.status === "ready")
      await sql`insert into zone_flow_cache(cache_key,expires_at,result)
        values(${key},clock_timestamp()+interval '10 minutes',${JSON.stringify(result)}::jsonb)
        on conflict(cache_key) do update set result=excluded.result,expires_at=excluded.expires_at`.execute(
        trx,
      );
    return result;
  });
}

export async function withFlowQuerySlot<T>(
  trx: Kysely<Database>,
  read: () => Promise<T>,
): Promise<T | undefined> {
  for (let slot = 0; slot < 5; slot++) {
    const {
      rows: [permit],
    } = await sql<{
      ok: boolean;
    }>`select pg_try_advisory_xact_lock(1314080592,${slot}) as ok`.execute(trx);
    if (!permit?.ok) continue;
    return read();
  }
}
