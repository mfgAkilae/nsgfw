import { expressionBuilder, sql, type Generated, type Kysely } from "kysely";
import type { Database } from "./index.js";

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
    expires_at: Generated<Date>;
    idle_until: Generated<Date>;
  };
}

export async function startLogin(
  db: Kysely<Database>,
  attempt: Omit<SessionTables["login_attempt"], "expires_at">,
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
    .returning(["nonce", "code_verifier"])
    .executeTakeFirst();
}

function deleteSession(db: Kysely<Database>, sessionHash: string) {
  return db
    .deleteFrom("auth_session")
    .where("session_hash", "=", sessionHash)
    .execute();
}

export function endSession(
  db: Kysely<Database>,
  sessionHash?: string,
  browserHash?: string,
) {
  return db.transaction().execute(async (trx) => {
    if (sessionHash) await deleteSession(trx, sessionHash);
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
  session: Omit<SessionTables["auth_session"], "expires_at" | "idle_until">,
) {
  await db.transaction().execute(async (trx) => {
    if (previousHash) await deleteSession(trx, previousHash);
    await trx
      .insertInto("user_preferences")
      .values({ tenant_id: session.tenant_id, object_id: session.object_id })
      .onConflict((conflict) =>
        conflict.columns(["tenant_id", "object_id"]).doNothing(),
      )
      .execute();
    await trx.insertInto("auth_session").values(session).execute();
  });
}

// Keep authorization, activity and preference writes in the same transaction as
// the session row lock, including when logout or reauthentication races a PATCH.
export function accessSession(
  db: Kysely<Database>,
  tenantId: string,
  sessionHash: string,
  preferences?: Preferences,
) {
  return db.transaction().execute(async (trx) => {
    const session = await trx
      .updateTable("auth_session")
      .set({ idle_until: sql<Date>`clock_timestamp() + interval '60 minutes'` })
      .where("session_hash", "=", sessionHash)
      .where("tenant_id", "=", tenantId)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .where("idle_until", ">", sql<Date>`clock_timestamp()`)
      .returning(["object_id", "display_name", "instance_admin"])
      .executeTakeFirst();
    if (!session) return undefined;
    const displayName = session.display_name;
    if (!session.instance_admin)
      return {
        displayName,
        instanceAdmin: false,
        preferences: null,
      };

    const owner = expressionBuilder<Database, "user_preferences">().and({
      tenant_id: tenantId,
      object_id: session.object_id,
    });
    const query = preferences
      ? trx
          .updateTable("user_preferences")
          .where(owner)
          .set(preferences)
          .returning(["language", "theme"])
      : trx
          .selectFrom("user_preferences")
          .where(owner)
          .select(["language", "theme"]);
    const saved = await query.executeTakeFirstOrThrow();
    return {
      displayName,
      objectId: session.object_id,
      instanceAdmin: true,
      preferences: saved,
    };
  });
}
