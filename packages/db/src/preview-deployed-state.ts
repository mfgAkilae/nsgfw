import { sql, type Kysely, type RawBuilder } from "kysely";
import type { WriteState } from "@nsgfw/engine";
import type { ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { freezeJson, withinJsonBudget } from "./retained-json.js";

type Db = Kysely<Database>;

type DeployedResource = {
  environment_id: string;
  resource_id: string;
  arm_state: ArmTarget | null;
} & (
  | { kind: "nsg"; value: WriteState["nsgs"][number] }
  | { kind: "subnet"; value: WriteState["subnets"][number] }
);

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
const columns = sql`d.environment_id,d.resource_id,d.arm_state,d.kind,d.value`;
const sort = sql`kind,resource_id`;

function fromTenant(tenantId: string, parentOnly = false) {
  const relation = parentOnly ? sql`only deployed_state` : sql`deployed_state`;
  return sql`from ${relation} d join environment e on e.id=d.environment_id
    where e.tenant_id=${tenantId}`;
}

function deployedResourcesQuery(tenantId: string) {
  return sql<DeployedResource>`select ${columns}
    ${fromTenant(tenantId)} order by d.kind,d.resource_id`;
}

export async function deployedResources(trx: Db, tenantId: string) {
  return (await deployedResourcesQuery(tenantId).execute(trx)).rows;
}

const maxRows = 64_000;
const retentionUnits = 128 * 1024 * 1024;
const retentionMs = 60_000;
const xidEpochSize = 2n ** 32n;

function columnExpression(relation: string, name: string) {
  return sql`(select ${sql.ref(name)} from ${sql.table(relation)} limit 0)`;
}

function sortCollation(name: string) {
  const column = columnExpression("deployed_state", name);
  return sql`case when pg_catalog.pg_typeof(${column}) in ('pg_catalog.text'::regtype,'pg_catalog.varchar'::regtype)
    then pg_catalog.to_regcollation(pg_catalog.pg_collation_for(${column}))::oid::text
    end`;
}

async function projection(trx: Db, tenantId: string) {
  // Hold the ordinary read's relation locks before checking effective RLS.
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
      and pg_catalog.current_setting('transaction_isolation') in ('repeatable read','serializable')
      and pg_catalog.pg_current_xact_id_if_assigned() is null
      and pg_catalog.has_table_privilege(c.oid,'SELECT')
      and not pg_catalog.row_security_active(c.oid)`.execute(trx);
  if (!heap?.supported) return;

  // Resolve the current attributes, types and sort collations through name
  // resolution and the parser. A catalog SELECT may predate projection DDL.
  const columns = Object.entries(queryColumns).flatMap(([relation, names]) =>
    names.map(
      (name) => sql`(select pg_catalog.json_build_array(
        a.objid, a.objsubid, pg_catalog.pg_typeof(${columnExpression(relation, name)})::oid
      ) from pg_catalog.pg_get_object_address(
        'table column', array[${relation},${name}]::text[], array[]::text[]
      ) a)`,
    ),
  );
  const {
    rows: [binding],
  } = await sql<{
    key: string;
    kind_collation: string | null;
    resource_collation: string | null;
    deployed_oid: string;
    environment_oid: string;
    oldest: string;
    newest: string;
  }>`select pg_catalog.json_build_array(
    pg_catalog.current_database(),current_user,pg_catalog.pg_postmaster_start_time(),
    pg_catalog.pg_relation_filenode('deployed_state'),${sql.join(columns)}
  )::text as key,
  ${sortCollation("kind")} as kind_collation,
  ${sortCollation("resource_id")} as resource_collation,
  pg_catalog.to_regclass('deployed_state')::oid::text as deployed_oid,
  pg_catalog.to_regclass('environment')::oid::text as environment_oid,
  pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text as oldest,
  pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text as newest`.execute(
    trx,
  );
  if (!binding?.kind_collation || !binding.resource_collation) return;

  const oldest = BigInt(binding.oldest);
  const epoch = oldest / xidEpochSize;
  if (epoch !== BigInt(binding.newest) / xidEpochSize) return;
  return {
    key: JSON.stringify([
      binding.key,
      binding.kind_collation,
      binding.resource_collation,
      epoch.toString(),
    ]),
    deployedOid: binding.deployed_oid,
    environmentOid: binding.environment_oid,
    oldest: Number(oldest % xidEpochSize),
  };
}

type Projection = NonNullable<Awaited<ReturnType<typeof projection>>>;

function rowsWithIdentity(
  tenantId: string,
  binding: Projection,
  fields: RawBuilder<unknown>,
) {
  // Only the heap parent can supply tuple identities. Keep all selected child
  // rows in the same load without asking a child (which may be foreign) for
  // heap system columns. A selected child on either side prevents reuse.
  return sql`select ${fields},
      d.tableoid::text || '/' || d.ctid::text || '/' || d.xmin::text || '/' || e.tableoid::text as identity,
      e.tableoid=${binding.environmentOid}::oid and d.xmin::text::bigint<${binding.oldest} as eligible
    ${fromTenant(tenantId, true)}
    union all
    select ${fields},null::text as identity,false as eligible
    ${fromTenant(tenantId)}
      and d.tableoid<>${binding.deployedOid}::oid`;
}

async function tupleSignature(trx: Db, tenantId: string, binding: Projection) {
  const {
    rows: [snapshot],
  } = await sql<{ signature: string }>`
    with tuples as (
      ${rowsWithIdentity(tenantId, binding, sql`d.kind,d.resource_id`)}
      order by ${sort} limit ${maxRows + 1}
    )
    select coalesce(string_agg(identity, ',' order by ${sort}),'') as signature
    from tuples
    having count(*)<=${maxRows} and coalesce(bool_and(eligible),true)`.execute(
    trx,
  );
  return snapshot?.signature;
}

async function loadResources(trx: Db, tenantId: string, binding: Projection) {
  // Bind the identities to the rows of this statement, including their order.
  // The preceding signature read may have used a different inheritance plan.
  const { rows } = await sql<
    DeployedResource & { identity: string | null; eligible: boolean }
  >`select * from (${rowsWithIdentity(tenantId, binding, columns)}) observed
    order by ${sort}`.execute(trx);
  const identities: string[] = [];
  let compatible = rows.length <= maxRows;
  const resources = rows.map(({ identity, eligible, ...resource }) => {
    if (compatible && eligible && identity !== null) identities.push(identity);
    else compatible = false;
    return resource;
  });
  return {
    resources,
    signature: compatible ? identities.join(",") : undefined,
  };
}

/** One bounded observation per Preview worker. The caller holds a repeatable-read transaction. */
export function previewDeployedResourcesReader() {
  let retained:
    | {
        tenant: string;
        projection: string;
        signature: string;
        resources: DeployedResource[];
      }
    | undefined;
  let expiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(expiry);
    retained = undefined;
  }
  return async (trx: Db, tenant: string) => {
    const binding = trx.isTransaction && (await projection(trx, tenant));
    if (!binding) {
      clear();
      return deployedResources(trx, tenant);
    }
    const cached = retained;
    if (cached?.tenant === tenant && cached.projection === binding.key) {
      const signature = await tupleSignature(trx, tenant, binding);
      if (retained === cached && signature === cached.signature)
        return cached.resources;
    }
    clear();
    const { resources, signature } = await loadResources(trx, tenant, binding);
    if (
      signature !== undefined &&
      withinJsonBudget([binding.key, signature, resources], {
        remaining: retentionUnits,
      })
    ) {
      freezeJson(resources);
      retained = { tenant, projection: binding.key, signature, resources };
      expiry = setTimeout(clear, retentionMs).unref();
    }
    return resources;
  };
}
