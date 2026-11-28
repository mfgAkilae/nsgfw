import { setTimeout as sleep } from "node:timers/promises";
import { sql, type Kysely } from "kysely";
import {
  AzureReadDeferred,
  type AzureReadBudget,
} from "@nsgfw/model/inventory";
import type { Database } from "./index.js";

// A single advisory slot per bucket covers all API and worker processes. ARM
// uses one bucket per subscription across all regions, ARG one per Instance.
export function sharedReadBudget(db: Kysely<Database>): AzureReadBudget {
  return {
    async run<T>(
      scope: string,
      send: () => Promise<{ value: T; cooldownMs: number }>,
    ) {
      const deadline = Date.now() + 20000;
      const spacing = scope === "graph" ? 350 : 61; // <=15 per 5s and <=5,000 per 5min
      for (;;) {
        const result = await db.connection().execute(async (conn) => {
          const lock = await sql<{
            locked: boolean;
          }>`select pg_try_advisory_lock(1314080582, hashtext(${scope})) as locked`.execute(
            conn,
          );
          if (!lock.rows[0]?.locked) return { wait: 50 };
          try {
            // Commit the reservation before I/O so a lost process still consumes its request.
            const permit =
              await sql`insert into azure_read_budget(scope,available_at)
            values (${scope},clock_timestamp() + ${spacing} * interval '1 millisecond')
            on conflict (scope) do update set available_at = excluded.available_at
            where azure_read_budget.available_at <= clock_timestamp() returning scope`.execute(
                conn,
              );
            if (!permit.rows.length) {
              const { rows } = await sql<{
                ms: number;
              }>`select ceil(extract(epoch from (available_at-clock_timestamp()))*1000)::float8 as ms
              from azure_read_budget where scope=${scope}`.execute(conn);
              return { wait: Math.max(1, rows[0]?.ms ?? spacing) };
            }
            const response = await send();
            if (response.cooldownMs > 0)
              await sql`update azure_read_budget set available_at=greatest(available_at,clock_timestamp() +
              ${Math.min(response.cooldownMs, 8640000000000000)}::float8 * interval '1 millisecond') where scope=${scope}`.execute(
                conn,
              );
            return { value: response.value };
          } finally {
            await sql`select pg_advisory_unlock(1314080582, hashtext(${scope}))`.execute(
              conn,
            );
          }
        });
        if ("value" in result) return result.value;
        if (Date.now() + result.wait > deadline)
          throw new AzureReadDeferred(
            "Azure read budget unavailable.",
            result.wait,
          );
        await sleep(result.wait);
      }
    },
  };
}
