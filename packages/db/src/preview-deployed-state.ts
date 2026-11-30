import { sql, type Kysely } from "kysely";
import type { WriteState } from "@nsgfw/engine";
import type { ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { freezeJson, withinJsonBudget } from "./retained-json.js";

type Db = Kysely<Database>;

function deployedResourcesQuery(tenantId: string) {
  return sql<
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
      where e.tenant_id=${tenantId} order by d.kind,d.resource_id`;
}

export async function deployedResources(trx: Db, tenantId: string) {
  const result = await deployedResourcesQuery(tenantId).execute(trx);
  return result.rows;
}

const maxRows = 64_000;
// The registered 40k-resource Estate needs about 121 MiB including its tuple key.
const retentionUnits = 128 * 1024 * 1024;
const retentionMs = 60_000;

const queryColumns = {
  deployed_state: [
    "environment_id",
    "resource_id",
    "arm_state",
    "kind",
    "value",
  ],
  environment: ["id", "tenant_id"],
};

async function projectionKey(trx: Db, tenantId: string) {
  // Parse the same projection and take its relation locks without evaluating
  // any row policy. Hold those locks before inspecting the current metadata.
  await sql`select 1 from (${deployedResourcesQuery(tenantId)}) resources limit 0`.execute(
    trx,
  );
  const {
    rows: [heap],
  } = await sql<{ supported: boolean }>`select count(*)=2 as supported
    from pg_catalog.pg_class c
    where c.oid in (pg_catalog.to_regclass('deployed_state'),pg_catalog.to_regclass('environment'))
      and c.relkind='r' and c.relpersistence='p'
      and c.relam=(select oid from pg_catalog.pg_am where amname='heap')
      and not c.relhassubclass
      and pg_catalog.current_setting('transaction_isolation') in ('repeatable read','serializable')
      and pg_catalog.pg_current_xact_id_if_assigned() is null
      and pg_catalog.has_table_privilege(c.oid,'SELECT')
      and not pg_catalog.row_security_active(c.oid)`.execute(trx);
  if (!heap?.supported) return;

  // The catalog scan can predate DDL in a repeatable-read transaction. Use
  // name resolution for the actual attribute number and the parser for its
  // type, under the same relation locks as the full read.
  const columns = Object.entries(queryColumns).flatMap(([relation, names]) =>
    names.map(
      (name) => sql`(select pg_catalog.json_build_array(
        a.objid, a.objsubid,
        pg_catalog.pg_typeof((select ${sql.ref(name)} from ${sql.table(relation)} limit 0))::oid
      ) from pg_catalog.pg_get_object_address(
        'table column', array[${relation},${name}]::text[], array[]::text[]
      ) a)`,
    ),
  );
  const {
    rows: [projection],
  } = await sql<{ key: string }>`select
    pg_catalog.json_build_array(${sql.join(columns)})::text as key`.execute(
    trx,
  );
  return projection?.key;
}

async function tupleSnapshot(trx: Db, tenantId: string) {
  const projection = await projectionKey(trx, tenantId);
  if (!projection) return;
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
    trunc(b.oldest / 4294967296),${projection}::text,t.signature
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
