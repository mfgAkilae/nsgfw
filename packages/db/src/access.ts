import { sql, type Kysely } from "kysely";
import {
  hasRole,
  scopePath,
  type ScopeNode,
  type Assignment,
  type AccessGrant,
  type PrincipalKind,
  type AccessRole,
} from "@nsgfw/model/access";
import type { Database } from "./index.js";
import { auditTransaction } from "./audit-log.js";

type Db = Kysely<Database>;
export interface AccessActor {
  id: string;
  sessionHash: string;
}

// Every access mutation and publication takes the same transaction-scoped lock.
// This orders a revocation against both a delegated assignment and a Commit.
export async function lockAccess(db: Db, write = false) {
  // The Environment catalog uses this exclusive lock when a subscription changes parent.
  if (write)
    await sql`select pg_advisory_xact_lock(1314080582, 66)`.execute(db);
  else
    await sql`select pg_advisory_xact_lock_shared(1314080582, 66)`.execute(db);
}

export async function scopeNodes(db: Db, tenant: string) {
  const { rows } =
    await sql<ScopeNode>`select key,kind,name,parent from access_scope where tenant_id=${tenant}
    union all select 'instance','instance','Instance',null order by name,key`.execute(
      db,
    );
  return new Map(rows.map((row) => [row.key, row]));
}

export async function sessionGrants(
  db: Db,
  tenant: string,
  actor: AccessActor,
) {
  const { rows } = await sql<AccessGrant>`
    with active as (
      select object_id,instance_admin,
        case when group_checked_at > clock_timestamp()-interval '15 minutes' then group_ids end as groups
      from auth_session where tenant_id=${tenant} and session_hash=${actor.sessionHash} and object_id=${actor.id}
        and least(expires_at,idle_until)>clock_timestamp() for share
    )
    select 'instance' as scope,'admin' as role from active where instance_admin
    union all select a.scope,a.role from scope_assignment a join active s on
      (a.kind='user' and a.principal_id::text=lower(s.object_id)) or
      (a.kind='group' and a.principal_id::text=any(s.groups))
    where a.tenant_id=${tenant} and (a.scope='instance' or exists
      (select 1 from access_scope n where n.tenant_id=a.tenant_id and n.key=a.scope))`.execute(
    db,
  );
  return rows;
}

type CandidateZone = { id: string; vnetId: string; environmentId: string };

export function zonePath(
  nodes: ReadonlyMap<string, ScopeNode>,
  id: string,
  candidate?: CandidateZone,
) {
  const path = scopePath(nodes, "zone:" + id);
  if (path.length || !candidate) return path;
  const parents = scopePath(nodes, "vnet:" + candidate.vnetId.toLowerCase());
  return parents.includes("environment:" + candidate.environmentId)
    ? parents
    : [];
}

// Only persisted Zone identities can fall back to their recorded Environment
// after subscription discovery or membership loses their current hierarchy.
export function committedZonePath(
  nodes: ReadonlyMap<string, ScopeNode>,
  zone: CandidateZone,
  retired = false,
) {
  const environment = "environment:" + zone.environmentId;
  if (!nodes.has(environment)) return [];
  const path = retired
    ? scopePath(nodes, "vnet:" + zone.vnetId.toLowerCase())
    : zonePath(nodes, zone.id, zone);
  return path.includes(environment) ? path : [environment, "instance"];
}

export async function missingEditorScopes(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  zoneIds: readonly string[],
  candidates:
    readonly CandidateZone[] | { setId: string; revision: number } = [],
) {
  if (hasRole(grants, "editor", ["instance"])) return [];
  if (!zoneIds.length) return ["instance"];
  const nodes = await scopeNodes(db, tenant);
  const missing = zoneIds.filter((id) => !nodes.has("zone:" + id));
  const committed = new Map<string, CandidateZone>();
  if (missing.length) {
    const rows = await db
      .selectFrom("rule_base_value")
      .select(["id", "value"])
      .where("kind", "=", "zone")
      .where("end_version", "is", null)
      .where("id", "in", missing)
      .execute();
    for (const row of rows) committed.set(row.id, row.value as CandidateZone);
  }
  let stagedZones: readonly CandidateZone[];
  if ("setId" in candidates) {
    // New Zones have no committed Scope yet. Resolve only their parents from
    // the author's reviewed revision, then check the current Scope tree below.
    const pending = missing.filter((id) => !committed.has(id));
    stagedZones = pending.length
      ? (
          await sql<CandidateZone>`select distinct on (zone_id) zone_id as id,
          value->>'vnetId' as "vnetId", value->>'environmentId' as "environmentId"
          from zone_operation where set_id=${candidates.setId} and revision<=${candidates.revision}
            and author_tenant=${tenant} and verb in ('onboard','reinstate') and zone_id=any(${pending}::text[])
          order by zone_id, revision desc`.execute(db)
        ).rows
      : [];
  } else {
    stagedZones = candidates;
  }
  const staged = new Map(stagedZones.map((z) => [z.id, z]));
  return zoneIds
    .filter((id) => {
      const recorded = committed.get(id);
      const path = recorded
        ? committedZonePath(nodes, recorded)
        : zonePath(nodes, id, staged.get(id));
      return !hasRole(grants, "editor", path);
    })
    .map((id) => "zone:" + id);
}

export async function readAccess(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  const nodes = await scopeNodes(db, tenant);
  const admin = new Set<string>();
  const visible = new Set<string>();
  for (const key of nodes.keys()) {
    const path = scopePath(nodes, key);
    if (hasRole(grants, "admin", path)) {
      admin.add(key);
      for (const ancestor of path) visible.add(ancestor);
    }
  }
  const { rows } =
    await sql<Assignment>`select scope,role,kind,principal_id::text as "principalId",
    assigned_by as "assignedBy", assigned_at as "assignedAt" from scope_assignment where tenant_id=${tenant}
    order by scope,kind,principal_id`.execute(db);
  return {
    nodes: [...nodes.values()]
      .filter((n) => visible.has(n.key))
      .map((n) => ({ ...n, manageable: admin.has(n.key) })),
    assignments: rows.filter((a) => visible.has(a.scope)),
  };
}

export async function changeAssignment(
  db: Db,
  tenant: string,
  actor: AccessActor & { name: string },
  change: {
    scope: string;
    principalId: string;
    kind: PrincipalKind;
    role?: AccessRole;
  },
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx, true);
    const grants = await sessionGrants(trx, tenant, actor);
    const path = scopePath(await scopeNodes(trx, tenant), change.scope);
    if (!path.length || !hasRole(grants, "admin", path)) return 403;
    const { rows } = await sql<{
      role: AccessRole;
    }>`select role from scope_assignment
      where tenant_id=${tenant} and scope=${change.scope} and kind=${change.kind}
        and principal_id=${change.principalId}::uuid`.execute(trx);
    const previous = rows[0]?.role;
    if (previous === change.role) return 204;
    if (change.role) {
      await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
        values (${tenant},${change.scope},${change.kind},${change.principalId}::uuid,${change.role},${actor.id})
        on conflict(tenant_id,scope,kind,principal_id) do update set
        role=excluded.role,assigned_by=excluded.assigned_by,assigned_at=clock_timestamp()
        where scope_assignment.role<>excluded.role`.execute(trx);
    } else {
      await sql`delete from scope_assignment where tenant_id=${tenant} and scope=${change.scope}
        and kind=${change.kind} and principal_id=${change.principalId}::uuid`.execute(
        trx,
      );
    }
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "access",
      action: change.role ? "assignRole" : "removeRole",
      subject: change.kind + " " + change.principalId,
      reason:
        (previous ?? "unassigned") +
        " → " +
        (change.role ?? "unassigned") +
        " (" +
        change.scope +
        ")",
      result: "success",
      scopes: path.filter(
        (scope) => scope !== "instance" || scope === change.scope,
      ),
    });
    return 204;
  });
}
