import { sql, type Kysely } from "kysely";
import type { WriteState } from "@nsgfw/engine";
import type { ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { freezeJson, withinJsonBudget } from "./retained-json.js";

type Db = Kysely<Database>;

export async function deployedResources(trx: Db, tenantId: string) {
  const result = await sql<
    {
      environment_id: string;
      resource_id: string;
      arm_state: ArmTarget | null;
    } & (
      | { kind: "nsg"; value: WriteState["nsgs"][number] }
      | { kind: "subnet"; value: WriteState["subnets"][number] }
    )
  >`
      select d.environment_id,d.resource_id,d.arm_state,d.kind,d.value from deployed_state d join environment e on e.id=d.environment_id
      where e.tenant_id=${tenantId} order by d.kind,d.resource_id`.execute(trx);
  return result.rows;
}

const maxRows = 64_000;
// The registered 40k-resource Estate costs about 92 MiB including its tuple key.
const retentionUnits = 96 * 1024 * 1024;
const retentionMs = 60_000;

async function tupleSnapshot(trx: Db, tenantId: string) {
  // Older column-level grants and non-heap relations keep the original read.
  const {
    rows: [heap],
  } = await sql<{ supported: boolean }>`select exists(
    select from pg_catalog.pg_class c
    where c.oid=pg_catalog.to_regclass('deployed_state')
      and c.relkind='r' and c.relpersistence='p'
      and c.relam=(select oid from pg_catalog.pg_am where amname='heap')
      and not c.relhassubclass
      and current_setting('transaction_isolation') in ('repeatable read','serializable')
      and pg_catalog.pg_current_xact_id_if_assigned() is null
      and pg_catalog.has_table_privilege(c.oid,'SELECT')
  ) as supported`.execute(trx);
  if (!heap?.supported) return;
  // A heap row version is identified by its TID and inserting transaction.
  // Before retaining it, require every raw xmin to precede the oldest active
  // XID in this epoch. A frozen row can otherwise alias a later heap tuple
  // whose TID and 32-bit xmin were reused. Skip snapshots spanning an epoch.
  const {
    rows: [snapshot],
  } = await sql<{ key: string }>`with bounds as (
    select pg_catalog.pg_snapshot_xmin(s)::text::numeric as oldest,
           pg_catalog.pg_snapshot_xmax(s)::text::numeric as newest
    from (select pg_catalog.pg_current_snapshot() as s) x
  ), tuples as (
    select count(*) as n,
           coalesce(max(t.xmin::text::bigint),0) as latest_row,
           coalesce(string_agg(t.ctid::text || '/' || t.xmin::text, ',' order by t.ctid),'') as signature
    from (
      select d.ctid,d.xmin from deployed_state d join environment e on e.id=d.environment_id
      where e.tenant_id=${tenantId} limit ${maxRows + 1}
    ) t
  )
  select pg_catalog.json_build_array(
    pg_catalog.current_database(),current_user,pg_catalog.pg_postmaster_start_time(),
    pg_catalog.to_regclass('deployed_state')::oid,pg_catalog.pg_relation_filenode('deployed_state'),
    trunc(b.oldest / 4294967296),t.signature
  )::text as key
  from bounds b cross join tuples t
  where t.n<=${maxRows}
    and trunc(b.oldest / 4294967296)=trunc(b.newest / 4294967296)
    and t.latest_row<mod(b.oldest,4294967296)`.execute(trx);
  return snapshot?.key;
}

/** One bounded observation per Preview worker. The caller holds a repeatable-read transaction. */
export function previewDeployedResourcesReader() {
  let retained:
    | {
        tenant: string;
        key: string;
        resources: Awaited<ReturnType<typeof deployedResources>>;
      }
    | undefined;
  let expiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(expiry);
    retained = undefined;
  }
  return async (trx: Db, tenant: string) => {
    const key = trx.isTransaction && (await tupleSnapshot(trx, tenant));
    if (key && retained?.tenant === tenant && retained.key === key)
      return retained.resources;
    clear();
    const resources = await deployedResources(trx, tenant);
    if (
      key &&
      withinJsonBudget([key, resources], { remaining: retentionUnits })
    ) {
      freezeJson(resources);
      retained = { tenant, key, resources };
      expiry = setTimeout(clear, retentionMs).unref();
    }
    return resources;
  };
}
