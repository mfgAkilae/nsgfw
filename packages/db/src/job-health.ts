import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";

export async function jobHealth(db: Kysely<Database>) {
  const { rows } = await sql<{
    name: string;
    retrying: number;
    failed: number;
    stalled: number;
  }>`
    select name,
      count(*) filter (where state = 'retry')::int as retrying,
      count(*) filter (where state = 'failed')::int as failed,
      count(*) filter (where state = 'active')::int as stalled
    from pgboss.job
    where not starts_with(name, '__pgboss__')
      and (
        state = 'retry'
        or (state = 'failed' and completed_on >= now() - interval '24 hours')
        or (
          state = 'active'
          and started_on + expire_seconds * interval '1 second' <= now()
        )
      )
    group by name
    order by name
  `.execute(db);
  return rows;
}
