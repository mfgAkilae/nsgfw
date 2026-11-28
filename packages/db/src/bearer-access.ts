import { sql, type Kysely } from "kysely";
import { lockAccess, sessionGrants, type BearerActor } from "./access.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
const hour = sql`date_trunc('hour', statement_timestamp(), 'UTC')`;

export function resolveBearer(
  db: Db,
  actor: BearerActor,
  groups?: (id: string, kind: BearerActor["kind"]) => Promise<string[]>,
) {
  return db
    .transaction()
    .setIsolationLevel("read committed")
    .execute(async (trx) => {
      const key = sql`tenant_id=${actor.tenantId} and object_id=${actor.id}::uuid`;
      await sql`insert into bearer_membership (tenant_id,object_id) values
      (${actor.tenantId},${actor.id}::uuid) on conflict do nothing`.execute(
        trx,
      );
      const cache = await sql<{
        refresh: boolean;
      }>`select checked_at is null or checked_at <=
      clock_timestamp() - case when groups is null then interval '30 seconds' else interval '15 minutes' end
      as refresh from bearer_membership where ${key} for update`.execute(trx);
      if (cache.rows[0]?.refresh) {
        const ids = await groups?.(actor.id, actor.kind).catch(() => null);
        await sql`update bearer_membership set groups=${ids ?? null}::text[], checked_at=clock_timestamp()
        where ${key}`.execute(trx);
      }
      await lockAccess(trx);
      const grants = await sessionGrants(trx, actor.tenantId, actor);
      if (grants.length) {
        // The rule workspace uses this owner row to serialize a principal's drafts.
        await trx
          .insertInto("user_preferences")
          .values({ tenant_id: actor.tenantId, object_id: actor.id })
          .onConflict((c) => c.columns(["tenant_id", "object_id"]).doNothing())
          .execute();
        return { grants };
      }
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
