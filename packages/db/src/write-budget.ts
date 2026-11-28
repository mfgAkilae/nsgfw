import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";

const capacity = 500;

// Each slot records one reserved attempt until five minutes after dispatch.
// Old workers use bare subscription IDs in this table. Regional reservations
// have distinct keys and do not change its primary key or runtime grants.
export function regionalWriteBudget() {
  const buckets = new Map<string, number[]>();

  return async (db: Kysely<Database>, subscription: string, region: string) => {
    const prefix =
      subscription.toLowerCase() + "/" + region.toLowerCase() + "/";
    const clock = await db
      .selectNoFrom([
        sql<Date>`clock_timestamp()`.as("now"),
        sql<Date | null>`(select available_at+interval '5 minutes' from arm_write_budget where subscription=${subscription.toLowerCase()})`.as(
          "legacyEnd",
        ),
      ])
      .executeTakeFirstOrThrow();
    const now = clock.now.getTime();
    if (clock.legacyEnd && clock.legacyEnd.getTime() > now)
      return clock.legacyEnd.getTime() - now;

    async function rebuild() {
      const { rows } = await sql<{
        slot: number;
        available_at: Date;
      }>`select split_part(subscription,'/',3)::int slot, available_at
        from arm_write_budget where starts_with(subscription,${prefix}) and available_at > clock_timestamp()`.execute(
        db,
      );
      const slots: number[] = Array<number>(capacity).fill(0);
      for (const row of rows) slots[row.slot] = row.available_at.getTime();
      buckets.set(prefix, slots);
      return slots;
    }

    let slots = buckets.get(prefix) ?? (await rebuild());
    // The publication lock serializes the reservation with other lease holders.
    // A conditional insert detects stale cache entries. A refresh under the
    // same lock can then see every other Environment's recent reservations.
    for (let attempt = 0; attempt < 2; attempt++) {
      const slot = slots.findIndex((end) => end <= now);
      if (slot < 0) return Math.max(1, Math.min(...slots) - now);
      const { rows } = await sql<{
        available_at: Date;
      }>`insert into arm_write_budget(subscription,available_at)
        values(${prefix + String(slot)},clock_timestamp()+interval '5 minutes')
        on conflict(subscription) do update set available_at=excluded.available_at where arm_write_budget.available_at<=clock_timestamp()
        returning available_at`.execute(db);
      if (rows[0]) {
        slots[slot] = rows[0].available_at.getTime();
        return 0;
      }
      slots = await rebuild();
    }
    return 1; // Timestamp precision at an expiring slot boundary.
  };
}
