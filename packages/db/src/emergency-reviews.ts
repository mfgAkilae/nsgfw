import { sql, type Kysely } from "kysely";
import {
  hasRole,
  scopePath,
  type AccessGrant,
  type ScopeNode,
} from "@nsgfw/model/access";
import { auditTransaction } from "./audit-log.js";
import {
  type AccessActor,
  lockAccess,
  scopeNodes,
  sessionGrants,
} from "./access.js";
import { scopedRead } from "./coverage-access.js";
import { isChangeSetAuthor } from "./change-sets.js";
import { freshEmergencySession, digestEvidence } from "./emergency.js";
import { prepareEmergencyRevert } from "./history-drafts.js";
import { recoveryStatus } from "./instance-recovery.js";
import type { Database } from "./index.js";

interface Scope {
  scope: string;
  path: string[];
  level: string;
}
type Decision = "approve" | "reject";
class EmergencyReviewExpired extends Error {}
interface Receipt {
  actor: string;
  decision: Decision;
  comment: string;
  reviewKey: string;
}
interface Review {
  version: number;
  set_id: string;
  revision: number;
  base_version: number;
  owner_id: string;
  reason: string;
  retranslationCarry: boolean;
  owed: Scope[];
  decisions: Record<string, Receipt>;
  revert_id: string | null;
}
const selectReview = sql`select e.version,c.set_id,c.revision,s.base_version,s.owner_id,e.request->>'reason' as reason,e.request ? 'retranslationCarry' as "retranslationCarry",e.owed,e.decisions,e.revert_id
 from emergency_commit e join version_commit c on c.number=e.version join change_set s on s.id=c.set_id`;
function visibleScope(
  r: Scope,
  role: "viewer" | "approver",
  grants: AccessGrant[],
  nodes: Map<string, ScopeNode>,
) {
  const path = scopePath(nodes, r.scope);
  const active = path.length
    ? path
    : scopePath(nodes, r.path.find((p) => nodes.has(p)) ?? "instance");
  return hasRole(
    grants,
    role,
    r.path.filter((p) => active.includes(p)),
  );
}

export async function emergencyHistory(
  db: Kysely<Database>,
  tenant: string,
  grants: AccessGrant[],
) {
  const nodes = await scopeNodes(db, tenant);
  const { rows } =
    await sql<Review>`${selectReview} where s.tenant_id=${tenant}`.execute(db);
  return new Map(
    rows.flatMap((row) => {
      const visible = row.owed.filter((r) =>
        visibleScope(r, "viewer", grants, nodes),
      );
      if (!visible.length) return [];
      return [
        [
          row.version,
          {
            reason: row.reason,
            ...(row.retranslationCarry && { retranslationCarry: true }),
            rejected: !!row.revert_id,
            scopes: visible.map((r) => ({
              scope: r.scope,
              decision: row.decisions[r.scope]?.decision ?? "pending",
              actor: row.decisions[r.scope]?.actor,
            })),
          },
        ],
      ] as const;
    }),
  );
}
async function project(
  db: Kysely<Database>,
  row: Review,
  actor: AccessActor,
  grants: AccessGrant[],
  nodes: Map<string, ScopeNode>,
) {
  const author = await isChangeSetAuthor(db, row.set_id, actor.id);
  const eligible = row.owed.filter((r) =>
    visibleScope(r, "approver", grants, nodes),
  );
  const pending = eligible.filter((r) => !row.decisions[r.scope]);
  const scopes = pending.map((r) => r.scope);
  const approvable = pending
    .filter((r) => !author || r.level !== "four-eyes")
    .map((r) => r.scope);
  return {
    version: row.version,
    baseVersion: row.base_version,
    reason: row.reason,
    ...(row.retranslationCarry && { retranslationCarry: true }),
    scopes,
    approvable,
    reviewKey: digestEvidence([actor.id, row.version, scopes, approvable]),
  };
}
export function emergencyReviews(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor,
) {
  return scopedRead(
    db,
    tenant,
    actor,
    "viewer",
    async (trx, access) =>
      (await pendingEmergencyReviews(trx, tenant, actor, access.grants)).map(
        ({ review }) => review,
      ),
    { currentMembership: true },
  );
}
export async function pendingEmergencyReviews(
  trx: Kysely<Database>,
  tenant: string,
  actor: AccessActor,
  grants: AccessGrant[],
) {
  const { rows } =
    await sql<Review>`${selectReview} where s.tenant_id=${tenant} and e.revert_id is null and exists(select from jsonb_array_elements(e.owed) r where not e.decisions ? (r->>'scope')) order by e.version desc`.execute(
      trx,
    );
  if (!rows.length) return [];
  const nodes = await scopeNodes(trx, tenant);
  const result = [];
  for (const row of rows) {
    const entry = await project(trx, row, actor, grants, nodes);
    if (entry.scopes.length) result.push({ id: row.set_id, review: entry });
  }
  return result;
}
export function decideEmergency(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor & { name: string },
  version: number,
  decision: Decision,
  comment: string,
  reviewKey: string,
  ownSubnets: readonly string[],
) {
  return auditTransaction(db, async (trx, record) => {
    if ((await recoveryStatus(trx, "share")).mode !== "normal")
      return { status: 409 };
    await lockAccess(trx, true);
    const grants = await sessionGrants(trx, tenant, actor, true);
    if (!("sessionHash" in actor) || !hasRole(grants, "approver"))
      return { status: 403 };
    const row = (
      await sql<Review>`${selectReview} where s.tenant_id=${tenant} and e.version=${version} for update of e`.execute(
        trx,
      )
    ).rows[0];
    if (!row) return { status: 404 };
    if (row.retranslationCarry && decision === "reject") return { status: 403 };
    const nodes = await scopeNodes(trx, tenant);
    const stillApprover = async (selected: Scope[]) => {
      const current = await sessionGrants(trx, tenant, actor, true);
      return selected.every((scope) =>
        visibleScope(scope, "approver", current, nodes),
      );
    };
    const reviewed = row.owed.filter((scope) => {
      const receipt = row.decisions[scope.scope];
      return receipt?.actor === actor.id && receipt.reviewKey === reviewKey;
    });
    if (reviewed.length) {
      if (!(await stillApprover(reviewed))) return { status: 403 };
      const exact = reviewed.every(({ scope }) => {
        const prior = row.decisions[scope];
        return prior?.comment === comment && prior.decision === decision;
      });
      return exact
        ? {
            status: 200,
            body: { revertId: decision === "reject" ? row.revert_id : null },
          }
        : { status: 409 };
    }
    const entry = await project(trx, row, actor, grants, nodes);
    const scopes = decision === "approve" ? entry.approvable : entry.scopes;
    if (!scopes.length) return { status: 403 };
    const selected = row.owed.filter((scope) => scopes.includes(scope.scope));
    if (!(await stillApprover(selected))) return { status: 403 };
    if (
      row.revert_id ||
      entry.reviewKey !== reviewKey ||
      (decision === "reject" && !comment.trim())
    )
      return { status: 409 };
    if (
      decision === "approve" &&
      !(await freshEmergencySession(trx, tenant, actor))
    )
      return { status: 428 };
    const revertId =
      decision === "reject"
        ? await prepareEmergencyRevert(
            trx,
            tenant,
            row,
            row.owner_id,
            version,
            record,
            ownSubnets,
          )
        : null;
    if (typeof revertId === "object" && revertId) return revertId;
    if (decision === "reject" && !revertId) return { status: 409 };
    // Revert preparation can wait on Publication. Roll back its Draft if
    // the Session or its directory membership expired while it was running.
    if (revertId && !(await stillApprover(selected)))
      throw new EmergencyReviewExpired();
    const receipts = Object.fromEntries(
      scopes.map((scope) => [
        scope,
        { actor: actor.id, decision, comment, reviewKey },
      ]),
    );
    await sql`update emergency_commit set decisions=decisions||${JSON.stringify(receipts)}::jsonb,revert_id=${revertId ?? null} where version=${version}`.execute(
      trx,
    );
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "approvals",
      action:
        decision === "approve"
          ? "approveEmergencyCommit"
          : "rejectEmergencyCommit",
      subject: "V" + String(version),
      setId: row.set_id,
      reason: comment || "Approval afterwards",
      result: revertId ?? "approved",
      scopes,
    });
    return { status: 200, body: { revertId } };
  }).catch((error: unknown) => {
    if (error instanceof EmergencyReviewExpired)
      return { status: 403, body: undefined };
    throw error;
  });
}
