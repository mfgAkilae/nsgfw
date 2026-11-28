import { setTimeout as delay } from "node:timers/promises";
import { sql, type Kysely } from "kysely";
import { lockAccess, sessionGrants, type BearerActor } from "./access.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
const hour = sql`date_trunc('hour', statement_timestamp(), 'UTC')`;

type Lookup = (id: string, kind: BearerActor["kind"]) => Promise<string[]>;

async function refreshMembership(db: Db, actor: BearerActor, lookup?: Lookup) {
  const key = sql`tenant_id=${actor.tenantId} and object_id=${actor.id}::uuid`;
  const stale = sql`bearer_membership.checked_at is null or bearer_membership.checked_at <= clock_timestamp() -
    case when bearer_membership.groups is null then interval '30 seconds' else interval '15 minutes' end`;
  let backoff = 25;
  for (;;) {
    const {
      rows: [cache],
    } = await sql<{ stale: boolean; busy: boolean }>`
      select (${stale}) as stale, refresh_until > clock_timestamp() as busy
      from bearer_membership where ${key}`.execute(db);
    if (cache && !cache.stale) return;
    if (!cache?.busy) {
      // The lease also fences a late result after a crashed or stalled refresh.
      const {
        rows: [claim],
      } = await sql<{ lease: string }>`
        insert into bearer_membership (tenant_id,object_id,refresh_until)
        values (${actor.tenantId},${actor.id}::uuid,clock_timestamp()+interval '30 seconds')
        on conflict (tenant_id,object_id) do update set refresh_until=excluded.refresh_until
        where (bearer_membership.refresh_until is null or bearer_membership.refresh_until <= clock_timestamp())
          and (${stale})
        returning refresh_until::text as lease`.execute(db);
      if (claim) {
        const ids = await lookup?.(actor.id, actor.kind).catch(() => null);
        const published = await sql`update bearer_membership
          set groups=${ids ?? null}::text[], checked_at=clock_timestamp(), refresh_until=null
          where ${key} and refresh_until=${claim.lease}::timestamptz`.execute(
          db,
        );
        if (published.numAffectedRows === 1n) return;
        continue;
      }
    }
    // Release the pool connection while another replica consults the directory.
    await delay(backoff);
    backoff = Math.min(backoff * 2, 250);
  }
}

export async function resolveBearer(
  db: Db,
  actor: BearerActor,
  groups?: Lookup,
) {
  await refreshMembership(db, actor, groups);
  return db
    .transaction()
    .setIsolationLevel("read committed")
    .execute(async (trx) => {
      await lockAccess(trx);
      const grants = await sessionGrants(trx, actor.tenantId, actor);
      if (grants.length) return { grants };
      // Order the choice of hour against the finalizer across the hour boundary.
      await sql`select pg_advisory_xact_lock_shared(1314080582,87)`.execute(
        trx,
      );
      const { rows } = await sql<{
        limited: boolean;
        retry: number;
      }>`insert into bearer_denial
      (hour,tenant_id,object_id,attempts) values (${hour},${actor.tenantId},${actor.id}::uuid,1)
      on conflict(hour,tenant_id,object_id) do update set attempts=bearer_denial.attempts+1
      returning attempts>5 as limited, greatest(1,ceil(extract(epoch from
      hour+interval '1 hour'-clock_timestamp())))::int as retry`.execute(trx);
      return {
        grants,
        retryAfter: rows[0]?.limited ? rows[0].retry : undefined,
      };
    });
}
