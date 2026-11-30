import {
  scopeApprovalLevels,
  effectiveApprovalLevel,
} from "./scoped-approval.js";
import { sql, type Kysely, type Transaction } from "kysely";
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
import { auditTransaction, type AuditEvent } from "./audit-log.js";

type Db = Kysely<Database>;
export interface BearerActor {
  id: string;
  tenantId: string;
  kind: "user" | "servicePrincipal";
  instanceAdmin: boolean;
  expiresAt: number;
}
export type SessionActor = { id: string; sessionHash: string };
export type ScheduledActor = {
  scheduleId: string;
  id: string;
  name: string;
  kind: "user" | "servicePrincipal";
};
export type AccessActor = SessionActor | BearerActor;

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

export function activePrincipal(
  tenant: string,
  actor: AccessActor | ScheduledActor,
  currentMembership = false,
) {
  if ("scheduleId" in actor)
    return sql`select ${actor.id}::text as object_id,${actor.kind}::text as kind,
      exists(select from auth_session where tenant_id=${tenant} and object_id=${actor.id}
        and ${actor.kind}='user' and instance_admin and least(expires_at,idle_until)>clock_timestamp() for share) as instance_admin,
      (select groups from bearer_membership where tenant_id=${tenant} and object_id::text=lower(${actor.id})
        and checked_at between clock_timestamp()-interval '15 minutes' and clock_timestamp() for share) as groups`;

  return "sessionHash" in actor
    ? sql`
      select object_id,instance_admin,'user' as kind,
        ${
          currentMembership
            ? sql`(select m.groups from bearer_membership m where m.tenant_id=s.tenant_id and m.object_id=case when pg_input_is_valid(s.object_id,'uuid') then s.object_id::uuid end
          and m.checked_at between clock_timestamp()-interval '15 minutes' and clock_timestamp() for share)`
            : sql`case when group_checked_at > clock_timestamp()-interval '15 minutes' then group_ids end`
        } as groups
      from auth_session s where tenant_id=${tenant} and session_hash=${actor.sessionHash} and object_id=${actor.id}
        and least(expires_at,idle_until)>clock_timestamp() for share`
    : sql`
      select ${actor.id}::text as object_id,${actor.instanceAdmin}::boolean as instance_admin,
        ${actor.kind}::text as kind,
        case when checked_at > clock_timestamp()-interval '15 minutes' then groups end as groups
      from bearer_membership where tenant_id=${tenant} and object_id=${actor.id}::uuid
        and tenant_id=${actor.tenantId} and to_timestamp(${actor.expiresAt})>clock_timestamp()`;
}
function grantsQuery(
  tenant: string,
  actor: AccessActor | ScheduledActor,
  currentMembership = false,
) {
  return sql<AccessGrant>`
    with active as (${activePrincipal(tenant, actor, currentMembership)})
    select 'instance' as scope,'admin' as role from active where instance_admin
    union all select a.scope,a.role from scope_assignment a join active s on
      (a.kind=s.kind and a.principal_id::text=lower(s.object_id)) or
      (a.kind='group' and a.principal_id::text=any(s.groups::text[]))
    where a.tenant_id=${tenant} and (a.scope='instance' or exists
      (select 1 from access_scope n where n.tenant_id=a.tenant_id and n.key=a.scope))`;
}
export async function sessionGrants(
  db: Db,
  tenant: string,
  actor: AccessActor | ScheduledActor,
  currentMembership = false,
) {
  return (await grantsQuery(tenant, actor, currentMembership).execute(db)).rows;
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
  const levels = await scopeApprovalLevels(db, tenant);
  return {
    nodes: [...nodes.values()]
      .filter((n) => visible.has(n.key))
      .map((n) => ({
        ...n,
        manageable: admin.has(n.key),
        approvalLevel: levels.get(n.key) ?? null,
        effectiveApprovalLevel: effectiveApprovalLevel(
          levels,
          scopePath(nodes, n.key),
        ),
      })),
    assignments: rows.filter((a) => visible.has(a.scope)),
  };
}

export interface AssignmentChange {
  scope: string;
  principalId: string;
  kind: PrincipalKind;
  role?: AccessRole;
}

export interface AssignmentIntent {
  change: AssignmentChange;
  scopePath: string[];
  assignmentVersion: string;
}

// Used inside a mutation statement after the Access lock and target rows are held.
export function freshAdmin(
  tenant: string,
  actor: SessionActor,
  path: string[],
) {
  return sql`authorized as materialized (
    select 1 from (${grantsQuery(tenant, actor)}) grants where role='admin' and scope=any(${path}::text[])
  ), fresh as materialized (
    select 1 from auth_session where tenant_id=${tenant} and object_id=${actor.id} and session_hash=${actor.sessionHash}
      and exists(select from authorized) and auth_time between statement_timestamp()-interval '15 minutes' and statement_timestamp()
  )`;
}
export function changeAssignment(
  db: Db,
  tenant: string,
  actor: SessionActor & { name: string },
  change: AssignmentChange,
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx, true);
    return applyAssignment(trx, record, tenant, actor, change);
  });
}

// Caller holds the exclusive Access lock, including when resuming after sign-in.
export async function applyAssignment(
  trx: Transaction<Database>,
  record: (event: AuditEvent) => void,
  tenant: string,
  actor: SessionActor & { name: string },
  change: AssignmentChange,
  expected?: AssignmentIntent,
) {
  const path = scopePath(await scopeNodes(trx, tenant), change.scope);
  if (!path.length) return { status: 403 } as const;
  // Acquire all potentially contended rows before sampling time and grants.
  const session = await trx
    .selectFrom("auth_session")
    .select("session_hash")
    .where("tenant_id", "=", tenant)
    .where("object_id", "=", actor.id)
    .where("session_hash", "=", actor.sessionHash)
    .forShare()
    .executeTakeFirst();
  if (!session) return { status: 403 } as const;
  const key = sql`tenant_id=${tenant} and scope=${change.scope} and kind=${change.kind}
    and principal_id=${change.principalId}::uuid`;
  const {
    rows: [existing],
  } = await sql<{
    role: AccessRole;
  }>`select role from scope_assignment where ${key} for update`.execute(trx);
  const previous = existing?.role;
  const {
    rows: [generation],
  } = await sql<{
    version: string;
  }>`select generation::text as version from scope_assignment_generation where ${key}`.execute(
    trx,
  );
  const version = generation?.version ?? "0";
  if (
    expected &&
    (version !== expected.assignmentVersion ||
      JSON.stringify(path) !== JSON.stringify(expected.scopePath))
  )
    return { status: 409 } as const;
  const mutation = change.role
    ? sql`
      insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
      select ${tenant},${change.scope},${change.kind},${change.principalId}::uuid,${change.role},${actor.id} from fresh
      on conflict(tenant_id,scope,kind,principal_id) do update set
        role=excluded.role,assigned_by=excluded.assigned_by,assigned_at=statement_timestamp()
        where scope_assignment.role<>excluded.role returning 1`
    : sql`
      delete from scope_assignment using fresh where tenant_id=${tenant} and scope=${change.scope}
        and kind=${change.kind} and principal_id=${change.principalId}::uuid returning 1`;
  const result = await sql<{
    authorized: boolean;
    fresh: boolean;
    changed: boolean;
  }>`
    with ${freshAdmin(tenant, actor, path)}, changed as (${mutation})
    select exists(select from authorized) as authorized, exists(select from fresh) as fresh,
           exists(select from changed) as changed`.execute(trx);
  const [status] = result.rows;
  if (!status) throw new Error("Missing Role assignment result");
  if (!status.authorized) return { status: 403 } as const;
  if (!status.fresh)
    return {
      status: 428,
      intent: { change, scopePath: path, assignmentVersion: version },
    } as const;
  if (!status.changed) return { status: 204 } as const;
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
  return { status: 204 } as const;
}
