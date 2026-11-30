import type { Transaction } from "kysely";
import type { Database } from "./index.js";
import type { AccessActor } from "./access.js";

export async function lockDraftAuthor(
  trx: Transaction<Database>,
  tenant: string,
  actor: AccessActor,
) {
  const owner = { tenant_id: tenant, object_id: actor.id };
  // Cookie login already creates the owner. A script can start its first draft directly.
  if (!("sessionHash" in actor)) {
    await trx
      .insertInto("user_preferences")
      .values(owner)
      .onConflict((c) => c.columns(["tenant_id", "object_id"]).doNothing())
      .execute();
  }
  await trx
    .selectFrom("user_preferences")
    .select("object_id")
    .where((eb) => eb.and(owner))
    // Serialize workspace changes while allowing hand-over's owner foreign key.
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
}
