import { sql, type Kysely } from "kysely";
import { armWriteTimeoutMs } from "@nsgfw/model/environments";
import type { Database } from "./index.js";

type Db = Kysely<Database>;

interface Attempt {
  environment: string;
  version: number;
  id: string;
}

// Each lease holder rebuilds a bucket on first use. Rows with no write ID
// were reserved by the previous worker. An open intent occupies its slot
// even if audit delivery or the HTTP call takes longer than five minutes.
// A finite sentinel stays readable by the previous regional pacer (JS Date).
export function regionalWriteBudget() {
  const buckets = new Map<string, number[]>();
  return async function reserve(
    db: Db,
    subscription: string,
    region: string,
    write: Attempt,
  ) {
    const sub = subscription.toLowerCase();
    const prefix = sub + "/" + region.toLowerCase() + "/";
    const clock = await db
      .selectNoFrom([
        sql<Date>`clock_timestamp()`.as("now"),
        sql<Date | null>`greatest(
        (select max(cooldown_until) from arm_write_budget where starts_with(subscription,${prefix})),
        (select available_at+interval '5 minutes' from arm_write_budget where subscription=${sub}))`.as(
          "cooldown",
        ),
      ])
      .executeTakeFirstOrThrow();
    const now = clock.now.getTime();
    if (clock.cooldown && clock.cooldown.getTime() > now)
      return { waitMs: clock.cooldown.getTime() - now };

    // A holder can see work from another Environment after a subscription
    // transfer. Include unresolved historical operations until readback.
    const active = await sql`select from arm_resource_write where
      status in ('inflight','uncertain') and (version,id)<>(${write.version},${write.id})
      and lower(split_part(resource_id,'/',3))=${sub}
      and coalesce(lower(region),lower(target->>'location'),${region.toLowerCase()})=${region.toLowerCase()}
      offset 9 limit 1`.execute(db);
    if (active.rows.length) return { waitMs: 1000 };

    async function rebuild() {
      const { rows } = await sql<{
        slot: number;
        end_ms: number | null;
      }>`select split_part(subscription,'/',3)::int slot,
        case when reserved_at is null or closed_at is not null then ceil(extract(epoch from available_at)*1000)::float8 end end_ms
        from arm_write_budget where starts_with(subscription,${prefix}) and available_at>clock_timestamp()`.execute(
        db,
      );
      const slots = Array<number>(500).fill(0);
      for (const row of rows) slots[row.slot] = row.end_ms ?? Infinity;
      buckets.set(prefix, slots);
      return slots;
    }

    let slots = buckets.get(prefix) ?? (await rebuild());
    for (let pass = 0; pass < 2; pass++) {
      const index = slots.findIndex((end) => end <= now);
      if (index < 0) {
        const next = Math.min(...slots);
        return {
          waitMs: Number.isFinite(next) ? Math.max(1, next - now) : 1000,
        };
      }
      const slot = prefix + String(index);
      const { rows } =
        await sql`insert into arm_write_budget(subscription,available_at,environment_id,version,write_id,reserved_at)
        values(${slot},'9999-12-31 UTC',${write.environment},${write.version},${write.id},clock_timestamp())
        on conflict(subscription) do update set available_at='9999-12-31 UTC',environment_id=excluded.environment_id,
        version=excluded.version,write_id=excluded.write_id,reserved_at=excluded.reserved_at,closed_at=null,cooldown_until=null
        where arm_write_budget.available_at<=clock_timestamp() returning subscription`.execute(
          db,
        );
      if (rows.length) {
        // Only this lease invocation uses this cache. On close, the next
        // reservation must see the actual end of the five-minute window.
        slots[index] = Infinity;
        return {
          close: async (trx: Db, cooldown: number) => {
            const end = await closeWriteAttempt(trx, slot, cooldown);
            slots[index] = end.getTime();
          },
        };
      }
      slots = await rebuild();
    }
    return { waitMs: 1 };
  };
}

async function closeWriteAttempt(db: Db, slot: string, cooldown: number) {
  // The pre-regional pacer checks only available_at during a rolling upgrade.
  const {
    rows: [attempt],
  } = await sql<{
    available_at: Date;
  }>`update arm_write_budget set closed_at=clock_timestamp(), available_at=clock_timestamp()+greatest(interval '5 minutes',${cooldown}::float8*interval '1 millisecond'),
    cooldown_until=case when ${cooldown}::float8>0 then clock_timestamp()+${cooldown}::float8*interval '1 millisecond' end
    where subscription=${slot} returning available_at`.execute(db);
  if (!attempt) throw new Error("Missing reserved ARM write attempt.");
  return attempt.available_at;
}

// A dead holder may have sent and lost the response. Charge each open
// attempt through takeover plus the transport timeout and the entire window.
export async function closeAbandonedAttempts(db: Db, env: string) {
  await sql`update arm_write_budget set closed_at=clock_timestamp(),
    available_at=clock_timestamp()+interval '5 minutes'+${armWriteTimeoutMs}::float8*interval '1 millisecond'
    where environment_id=${env} and closed_at is null and reserved_at is not null`.execute(
    db,
  );
}
