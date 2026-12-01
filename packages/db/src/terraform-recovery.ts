import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";

/**
 * Open stage and Overwrite pull requests whose auto-merge or auto-complete
 * the worker has not withdrawn since Recovery mode started.
 */
export async function armedPullRequests(db: Kysely<Database>, tenant: string) {
  const { rows } = await sql<{
    environmentId: string;
    environmentName: string;
    number: number;
    url: string;
    error: string | null;
  }>`select e.id as "environmentId",e.name as "environmentName",(s.pull->>'number')::int as number,s.pull->>'url' as url,
      case when p.attempted_at>=r.since then p.error end as error
    from instance_recovery r
    join environment e on e.tenant_id=${tenant} and e.deployment_mode='Terraform'
    join terraform_stage s on s.environment_id=e.id and s.status='open' and s.pull is not null
    left join terraform_recovery_pull p on p.environment_id=s.environment_id and p.version=s.version
      and p.position=s.position
    where r.since is not null and (p.withdrawn_at is null or p.withdrawn_at<r.since)
    order by e.name,e.id,s.version,s.position`.execute(db);
  return rows;
}
