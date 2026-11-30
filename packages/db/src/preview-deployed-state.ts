import { sql, type Kysely } from "kysely";
import type { WriteState } from "@nsgfw/engine";
import type { ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import type { DeployedMemberRow } from "./deployment-members.js";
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
type DeployedMember = {
  environment_id: string;
  resource_id: string;
  arm_state: ArmTarget;
} & DeployedMemberRow;
/** Both relations hold Deployed rows with the same projected columns. */
type Relation = "deployed_state" | "deployed_member";
interface Rows {
  deployed_state: DeployedResource;
  deployed_member: DeployedMember;
}

const queryColumns = {
  deployed: ["environment_id", "resource_id", "arm_state", "kind", "value"],
  environment: ["id", "tenant_id"],
};
const columns = sql`d.environment_id,d.resource_id,d.arm_state,d.kind,d.value`;
const sort = sql`kind,resource_id`;

type RelationAddress = { oid: string; names: string[] };

function fromTenant(
  relation: Relation,
  tenantId: string,
  parents?: { deployed: RelationAddress; environment: RelationAddress },
  parentOnly = false,
) {
  const only = parentOnly ? sql`only ` : sql``;
  const deployed = parents
    ? sql.id(...parents.deployed.names)
    : sql.table(relation);
  const environment = parents
    ? sql.id(...parents.environment.names)
    : sql`environment`;
  return sql`from ${only}${deployed} d join ${only}${environment} e on e.id=d.environment_id
    where e.tenant_id=${tenantId}`;
}

function deployedRowsQuery<R extends Relation>(relation: R, tenantId: string) {
  return sql<Rows[R]>`select ${columns}
    ${fromTenant(relation, tenantId)} order by d.kind,d.resource_id`;
}

export async function deployedRows<R extends Relation>(
  trx: Db,
  tenantId: string,
  relation: R,
) {
  return (await deployedRowsQuery(relation, tenantId).execute(trx)).rows;
}

export function deployedResources(trx: Db, tenantId: string) {
  return deployedRows(trx, tenantId, "deployed_state");
}

/** The Managed ASGs and memberships member steps confirmed (ADR 0024). */
export function deployedMembers(trx: Db, tenantId: string) {
  return deployedRows(trx, tenantId, "deployed_member");
}

const maxRows = 64_000;
const retentionUnits = 128 * 1024 * 1024;
const retentionMs = 60_000;
const xidEpochSize = 2n ** 32n;

function columnExpression(relation: RelationAddress, name: string) {
  return sql`(select ${sql.ref(name)} from ${sql.id(...relation.names)} limit 0)`;
}

function sortCollation(relation: RelationAddress, name: string) {
  const column = columnExpression(relation, name);
  return sql`case when pg_catalog.pg_typeof(${column}) in ('pg_catalog.text'::regtype,'pg_catalog.varchar'::regtype)
    then pg_catalog.to_regcollation(pg_catalog.pg_collation_for(${column}))::oid::text
    end`;
}

async function projection(trx: Db, relation: Relation, tenantId: string) {
  // Hold the ordinary read's relation locks before checking effective RLS.
  await sql`select 1 from (${deployedRowsQuery(relation, tenantId)}) resources limit 0`.execute(
    trx,
  );
  const { rows: roots } = await sql<RelationAddress & { relname: string }>`
    select c.oid::text,c.relname,a.object_names as names
    from pg_catalog.pg_class c
    cross join lateral pg_catalog.pg_identify_object_as_address('pg_catalog.pg_class'::regclass,c.oid,0) a
    where c.oid in (pg_catalog.to_regclass(${relation}),pg_catalog.to_regclass('environment'))
      and c.relkind='r' and c.relpersistence='p'
      and c.relam=(select oid from pg_catalog.pg_am where amname='heap')
      and pg_catalog.current_setting('transaction_isolation') in ('repeatable read','serializable')
      and pg_catalog.pg_current_xact_id_if_assigned() is null
      and pg_catalog.has_table_privilege(c.oid,'SELECT')
      and not pg_catalog.row_security_active(c.oid)`.execute(trx);
  const deployed = roots.find((row) => row.relname === relation);
  const environment = roots.find((row) => row.relname === "environment");
  if (!deployed || !environment) return;

  // Resolve attributes and collations against the same fixed relations as
  // the candidate read. Reject an attribute address from another relation.
  const attributes = [
    [deployed, queryColumns.deployed],
    [environment, queryColumns.environment],
  ] as const;
  const fields = attributes.flatMap(([table, names]) =>
    names.map(
      (name) => sql`(select pg_catalog.json_build_array(
        a.objid,a.objsubid,pg_catalog.pg_typeof(${columnExpression(table, name)})::oid
      )::text from pg_catalog.pg_get_object_address(
        'table column',array_append(${table.names}::text[],${name}::text),array[]::text[]
      ) a where a.objid=${table.oid}::oid)`,
    ),
  );
  const {
    rows: [binding],
  } = await sql<{
    key: string | null;
    kind_collation: string | null;
    resource_collation: string | null;
    oldest: string;
    newest: string;
  }>`select pg_catalog.json_build_array(
    pg_catalog.current_database(),current_user,pg_catalog.pg_postmaster_start_time(),
    pg_catalog.pg_relation_filenode(${deployed.oid}::oid::regclass)
  )::text || ':' || ${sql.join(fields, sql` || ',' || `)} as key,
  ${sortCollation(deployed, "kind")} as kind_collation,
  ${sortCollation(deployed, "resource_id")} as resource_collation,
  pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text as oldest,
  pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text as newest`.execute(
    trx,
  );
  if (!binding?.key || !binding.kind_collation || !binding.resource_collation)
    return;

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
    deployed,
    environment,
    oldest: Number(oldest % xidEpochSize),
  };
}

type Projection = NonNullable<Awaited<ReturnType<typeof projection>>>;

function boundParents(binding: Projection) {
  return sql`d.tableoid=${binding.deployed.oid}::oid
    and e.tableoid=${binding.environment.oid}::oid`;
}

function ordinaryRowCount(
  relation: Relation,
  tenantId: string,
  binding: Projection,
) {
  // Check the current unqualified names and the row origins of the
  // inheritance-expanded join in this statement. Both optimized reads
  // use the same qualified names, so a shadow view need not expose tableoid.
  // Keep column access checks on the ordinary projection as well.
  return sql`select count(*) from (
      select ${columns},d.tableoid as deployed_oid,e.tableoid as environment_oid
      ${fromTenant(relation, tenantId, binding)}
    ) ordinary
    having bool_and(deployed_oid=${binding.deployed.oid}::oid
      and environment_oid=${binding.environment.oid}::oid)
    and pg_catalog.to_regclass(${relation})=${binding.deployed.oid}::oid
    and pg_catalog.to_regclass('environment')=${binding.environment.oid}::oid
    and not pg_catalog.row_security_active(${binding.deployed.oid}::oid)
    and not pg_catalog.row_security_active(${binding.environment.oid}::oid)`;
}

const identity = sql`d.ctid::text || '/' || d.xmin::text`;
function eligible(binding: Projection) {
  return sql`d.xmin::text::bigint<${binding.oldest}`;
}

async function tupleSignature(
  trx: Db,
  relation: Relation,
  tenantId: string,
  binding: Projection,
) {
  const {
    rows: [snapshot],
  } = await sql<{ signature: string }>`
    with tuples as (
      select ${identity} as identity,${eligible(binding)} as eligible,d.kind,d.resource_id
      ${fromTenant(relation, tenantId, binding, true)} and ${boundParents(binding)}
      order by ${sort} limit ${maxRows + 1}
    )
    select string_agg(identity, ',' order by ${sort}) as signature
    from tuples
    having count(*)<=${maxRows} and bool_and(eligible)
      and count(*)=(${ordinaryRowCount(relation, tenantId, binding)})`.execute(
    trx,
  );
  return snapshot?.signature;
}

async function loadRows<R extends Relation>(
  trx: Db,
  relation: R,
  tenantId: string,
  binding: Projection,
) {
  // Let PostgreSQL count the selected parents without spooling their JSON.
  // The count, row origins and returned payload share the statement snapshot.
  const { rows } = await sql<
    Rows[R] & { identity: string; eligible: boolean }
  >`with observed as not materialized (
      select ${columns},${identity} as identity,${eligible(binding)} as eligible
      ${fromTenant(relation, tenantId, binding, true)} and ${boundParents(binding)}
    )
    select * from observed
    where (select count(*) from observed)=(${ordinaryRowCount(relation, tenantId, binding)})
    order by ${sort}`.execute(trx);
  if (!rows.length) return;
  const identities: string[] = [];
  let compatible = rows.length <= maxRows;
  const resources = rows.map(({ identity, eligible, ...resource }) => {
    if (compatible && eligible) identities.push(identity);
    else compatible = false;
    return resource as unknown as Rows[R];
  });
  return {
    resources,
    signature: compatible ? identities.join(",") : undefined,
  };
}

/** One bounded observation per Preview worker. The caller holds a repeatable-read transaction. */
export function previewDeployedResourcesReader() {
  return previewDeployedRowsReader("deployed_state");
}

/** Deployed membership for the member-step validation of a Preview. */
export function previewDeployedMembersReader() {
  return previewDeployedRowsReader("deployed_member");
}

export function previewDeployedRowsReader<R extends Relation>(relation: R) {
  let retained:
    | {
        tenant: string;
        projection: string;
        signature: string;
        resources: Rows[R][];
      }
    | undefined;
  let expiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(expiry);
    retained = undefined;
  }
  async function readCandidate(trx: Db, tenant: string) {
    const binding = await projection(trx, relation, tenant);
    if (!binding) {
      clear();
      return;
    }
    const cached = retained;
    if (cached?.tenant === tenant && cached.projection === binding.key) {
      const signature = await tupleSignature(trx, relation, tenant, binding);
      if (retained === cached && signature === cached.signature) {
        // Reuse extends retention. The tuple signature is checked every read.
        expiry?.refresh();
        return cached.resources;
      }
    }
    clear();
    const loaded = await loadRows(trx, relation, tenant, binding);
    if (!loaded) return;
    const { resources, signature } = loaded;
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
  }
  return async (trx: Db, tenant: string) => {
    if (!trx.isTransaction) {
      clear();
      return deployedRows(trx, tenant, relation);
    }
    // A schema can be renamed while the transaction holds its table locks.
    // Keep the caller's snapshot usable if a captured name no longer resolves.
    await sql`savepoint preview_deployed_candidate`.execute(trx);
    let resources: Rows[R][] | undefined;
    try {
      resources = await readCandidate(trx, tenant);
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        (error.code === "42P01" || error.code === "3F000")
      ))
        throw error;
      clear();
      await sql`rollback to savepoint preview_deployed_candidate`.execute(trx);
    }
    await sql`release savepoint preview_deployed_candidate`.execute(trx);
    return resources ?? deployedRows(trx, tenant, relation);
  };
}
