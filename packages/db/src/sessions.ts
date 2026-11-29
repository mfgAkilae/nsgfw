import { freshEmergencySession } from "./emergency.js";
import {
  expressionBuilder,
  sql,
  type Generated,
  type Kysely,
  type ColumnType,
  type Insertable,
} from "kysely";
import { auditTransaction } from "./audit-log.js";
import type { Database } from "./index.js";
import {
  applyAssignment,
  lockAccess,
  sessionGrants,
  type AssignmentIntent,
} from "./access.js";

import { applyApprovalLevel, type ApprovalIntent } from "./versions.js";
import {
  applyManualRecovery,
  drainRecoveryWrites,
  type RecoveryIntent,
} from "./instance-recovery.js";
import { applyScopedLevel, type ScopedLevelIntent } from "./scoped-approval.js";
import { applyReview, type ReviewIntent } from "./approval-review.js";
export type StepUpIntent =
  | { refreshForEmergency: true }
  | RecoveryIntent
  | ReviewIntent
  | AssignmentIntent
  | ApprovalIntent
  | ScopedLevelIntent;

export interface Preferences {
  language: "en" | "de";
  theme: "light" | "dark";
}

export interface SessionTables {
  login_attempt: {
    browser_hash: string;
    state_hash: string;
    nonce: string;
    code_verifier: string;
    step_up_intent: ColumnType<StepUpIntent | null, string | undefined, never>;
    expires_at: Generated<Date>;
  };
  user_preferences: {
    tenant_id: string;
    object_id: string;
    language: Generated<Preferences["language"]>;
    theme: Generated<Preferences["theme"]>;
  };
  auth_session: {
    session_hash: string;
    tenant_id: string;
    object_id: string;
    display_name: string;
    instance_admin: boolean;
    auth_time: Date | null;
    group_ids: string[] | null;
    group_checked_at: Date | null;
    expires_at: Generated<Date>;
    idle_until: Generated<Date>;
  };
}

export async function startLogin(
  db: Kysely<Database>,
  attempt: Omit<Insertable<SessionTables["login_attempt"]>, "expires_at">,
) {
  await db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom("login_attempt")
      .where("expires_at", "<=", sql<Date>`now()`)
      .execute();
    await trx
      .deleteFrom("auth_session")
      .where(sql<Date>`least(expires_at, idle_until)`, "<=", sql<Date>`now()`)
      .execute();
    await trx.insertInto("login_attempt").values(attempt).execute();
  });
}

export function takeLogin(
  db: Kysely<Database>,
  browserHash: string,
  stateHash: string,
) {
  return db
    .deleteFrom("login_attempt")
    .where("browser_hash", "=", browserHash)
    .where("state_hash", "=", stateHash)
    .where("expires_at", ">", sql<Date>`clock_timestamp()`)
    .returning(["nonce", "code_verifier", "step_up_intent"])
    .executeTakeFirst();
}

function deleteSession(db: Kysely<Database>, sessionHash: string) {
  return db
    .deleteFrom("auth_session")
    .where("session_hash", "=", sessionHash)
    .returning(["tenant_id", "object_id", "display_name", "instance_admin"])
    .executeTakeFirst();
}

export function endSession(
  db: Kysely<Database>,
  sessionHash?: string,
  browserHash?: string,
) {
  return auditTransaction(db, async (trx, record) => {
    const ended = sessionHash
      ? await deleteSession(trx, sessionHash)
      : undefined;
    if (ended)
      record({
        tenantId: ended.tenant_id,
        actorId: ended.object_id,
        actor: ended.display_name,
        kind: "access",
        action: "signOut",
        subject: "Session",
        reason: "Signed out of the console",
        result: "success",
        scopes: ["instance"],
      });
    if (browserHash)
      await trx
        .deleteFrom("login_attempt")
        .where("browser_hash", "=", browserHash)
        .execute();
  });
}

export async function replaceSession(
  db: Kysely<Database>,
  previousHash: string | undefined,
  session: Omit<
    SessionTables["auth_session"],
    "expires_at" | "idle_until" | "group_ids" | "group_checked_at" | "auth_time"
  > & { auth_time?: Date | null },
  groups?: string[] | null,
  intent?: StepUpIntent,
  readWriters?: import("@nsgfw/model").ReadWriterEvidence,
) {
  const rotation = await auditTransaction(db, async (trx, record) => {
    const {
      rows: [gate],
    } = await sql<{
      blocked: boolean;
    }>`select since is not null or check_pending or checked_at is null or checked_at<=clock_timestamp()-interval '24 hours' as blocked from instance_recovery ${intent && "recoveryReason" in intent ? sql`for update` : sql`for share`}`.execute(
      trx,
    );
    if (gate?.blocked && !session.instance_admin) {
      record({
        tenantId: session.tenant_id,
        actorId: session.object_id,
        actor: session.display_name,
        kind: "denied",
        action: "signIn",
        subject: "Session",
        reason: "Recovery requires InstanceAdmin",
        result: "denied",
        scopes: ["instance"],
      });
      return { rotated: false, recovery: true } as const;
    }
    if (intent) {
      if (!previousHash) return { rotated: false } as const;
      // Lock order matches the assignment transaction. A concurrent logout,
      // account switch or sibling step-up consumes the old Session first.
      await lockAccess(trx, true);
      const active = await trx
        .selectFrom("auth_session")
        .where("session_hash", "=", previousHash)
        .where("tenant_id", "=", session.tenant_id)
        .where("object_id", "=", session.object_id)
        .select("session_hash")
        .forUpdate()
        .executeTakeFirst();
      if (!active) return { rotated: false } as const;
      const ended = await trx
        .deleteFrom("auth_session")
        .where("session_hash", "=", previousHash)
        .where(sql<boolean>`least(expires_at,idle_until)>statement_timestamp()`)
        .returning("session_hash")
        .executeTakeFirst();
      if (!ended) return { rotated: false } as const;
    } else if (previousHash) await deleteSession(trx, previousHash);
    await trx
      .insertInto("user_preferences")
      .values({ tenant_id: session.tenant_id, object_id: session.object_id })
      .onConflict((conflict) =>
        conflict.columns(["tenant_id", "object_id"]).doNothing(),
      )
      .execute();
    await trx
      .insertInto("auth_session")
      .values({
        ...session,
        auth_time: session.auth_time ?? null,
        group_ids: groups ?? null,
        group_checked_at:
          groups === undefined ? null : sql<Date>`clock_timestamp()`,
      })
      .execute();
    if (session.instance_admin)
      await sql`insert into instance_settings(tenant_id,bootstrap_seen) values(${session.tenant_id},true)
        on conflict (tenant_id) do update set bootstrap_seen=true where not instance_settings.bootstrap_seen`.execute(
        trx,
      );
    const grants = await sessionGrants(trx, session.tenant_id, {
      id: session.object_id,
      sessionHash: session.session_hash,
    });
    record({
      tenantId: session.tenant_id,
      actorId: session.object_id,
      actor: session.display_name,
      kind: grants.length ? "access" : "denied",
      action: "signIn",
      subject: "Session",
      reason: grants.length
        ? "Signed in to the console"
        : "Console Role required",
      result: grants.length ? "success" : "noAccess",
      scopes: ["instance"],
    });
    const actor = {
      id: session.object_id,
      sessionHash: session.session_hash,
      name: session.display_name,
    };
    const result =
      intent &&
      ("refreshForEmergency" in intent
        ? {
            status: (await freshEmergencySession(trx, session.tenant_id, actor))
              ? 204
              : 428,
          }
        : "recoveryReason" in intent
          ? await applyManualRecovery(
              trx,
              record,
              session.tenant_id,
              session.session_hash,
              intent,
            )
          : "setId" in intent
            ? await applyReview(
                trx,
                record,
                session.tenant_id,
                actor,
                intent.setId,
                intent.revision,
                "approve",
                "",
                intent,
                undefined,
                readWriters,
              )
            : "scope" in intent
              ? await applyScopedLevel(
                  trx,
                  record,
                  session.tenant_id,
                  actor,
                  intent.scope,
                  intent.level,
                  intent,
                )
              : "level" in intent
                ? await applyApprovalLevel(
                    trx,
                    record,
                    session.tenant_id,
                    actor,
                    intent.level,
                    intent,
                  )
                : await applyAssignment(
                    trx,
                    record,
                    session.tenant_id,
                    actor,
                    intent.change,
                    intent,
                  ));
    return { rotated: true, status: result?.status ?? 204 } as const;
  });
  // Admission must already be closed and the activation locks released before waiting.
  if (
    intent &&
    "recoveryReason" in intent &&
    !intent.endSince &&
    !intent.identityChoice &&
    !intent.handover &&
    rotation.rotated &&
    rotation.status === 204
  )
    await drainRecoveryWrites(db);
  return rotation;
}

// Keep authorization, activity and preference writes in the same transaction as
// the session row lock, including when logout or reauthentication races a PATCH.
export function accessSession(
  db: Kysely<Database>,
  tenantId: string,
  sessionHash: string,
  preferences?: Preferences,
  groups?: (id: string) => Promise<string[]>,
  currentMembership = false,
) {
  return auditTransaction(db, async (trx, record) => {
    const session = await trx
      .updateTable("auth_session")
      .set({ idle_until: sql<Date>`clock_timestamp() + interval '60 minutes'` })
      .where("session_hash", "=", sessionHash)
      .where("tenant_id", "=", tenantId)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .where("idle_until", ">", sql<Date>`clock_timestamp()`)
      .returning([
        "object_id",
        "display_name",
        "instance_admin",
        sql<Date | null>`auth_time + interval '15 minutes'`.as("freshUntil"),
        sql<boolean>`group_checked_at is null or group_checked_at <= clock_timestamp() - case when group_ids is null then interval '30 seconds' else interval '15 minutes' end`.as(
          "refresh",
        ),
      ])
      .executeTakeFirst();
    if (!session) return undefined;
    const displayName = session.display_name;
    if (session.refresh && groups) {
      const ids = await groups(session.object_id).catch(() => null);
      await trx
        .updateTable("auth_session")
        .set({ group_ids: ids, group_checked_at: sql<Date>`clock_timestamp()` })
        .where("session_hash", "=", sessionHash)
        .execute();
    }
    const grants = await sessionGrants(
      trx,
      tenantId,
      { id: session.object_id, sessionHash },
      currentMembership,
    );
    if (!grants.length)
      return {
        displayName,
        objectId: session.object_id,
        sessionHash,
        preferences: null,
        grants,
      };

    const owner = expressionBuilder<Database, "user_preferences">().and({
      tenant_id: tenantId,
      object_id: session.object_id,
    });
    const readPreferences = trx
      .selectFrom("user_preferences")
      .where(owner)
      .select(["language", "theme"]);
    const previous = await (
      preferences ? readPreferences.forUpdate() : readPreferences
    ).executeTakeFirstOrThrow();
    if (
      !preferences ||
      (previous.language === preferences.language &&
        previous.theme === preferences.theme)
    )
      return {
        displayName,
        objectId: session.object_id,
        instanceAdmin: session.instance_admin,
        freshUntil: session.freshUntil?.getTime() ?? null,
        sessionHash,
        grants,
        preferences: previous,
      };
    record({
      tenantId,
      actorId: session.object_id,
      actor: displayName,
      kind: "settings",
      action: "setPreferences",
      subject: "Console preferences",
      reason: preferences.language + " / " + preferences.theme,
      result: "success",
      scopes: ["instance"],
    });
    const query = trx
      .updateTable("user_preferences")
      .where(owner)
      .set(preferences)
      .returning(["language", "theme"]);
    const saved = await query.executeTakeFirstOrThrow();
    return {
      displayName,
      objectId: session.object_id,
      sessionHash,
      instanceAdmin: session.instance_admin,
      freshUntil: session.freshUntil?.getTime() ?? null,
      grants,
      preferences: saved,
    };
  });
}
