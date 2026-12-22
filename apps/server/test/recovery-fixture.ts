import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { sql } from "kysely";
import {
  applyManualRecovery,
  auditTransaction,
  checkRecovery,
} from "@nsgfw/db";
import { db, envId, session, tenantId } from "./publication-fixture.js";

async function manual(
  intent: Omit<Parameters<typeof applyManualRecovery>[4], "recoveryReason">,
) {
  const admin = randomUUID();
  await session(admin);
  const { session_hash } = await db
    .selectFrom("auth_session")
    .select("session_hash")
    .where("object_id", "=", admin)
    .executeTakeFirstOrThrow();
  await sql`update auth_session set auth_time=clock_timestamp() where session_hash=${session_hash}`.execute(
    db,
  );
  return auditTransaction(db, (trx, record) =>
    applyManualRecovery(trx, record, tenantId, session_hash, {
      recoveryReason: "copy",
      ...intent,
    }),
  );
}
const instance = async () =>
  (await db.selectFrom("nsgfw_instance").select("id").executeTakeFirstOrThrow())
    .id;

/** The database starts as a copy under another Tool identity, an admin
 * chooses Copy and ends Recovery mode. `confirm` confirms the Handover. */
export async function copyInstance() {
  const previous = await instance();
  const objectId = randomUUID(),
    clientId = randomUUID();
  await checkRecovery(db, {
    tenantId,
    clientId,
    observe: () => Promise.resolve({ objectId, highest: 1 }),
  });
  const {
    rows: [mode],
  } = await sql<{ since: Date }>`select since from instance_recovery`.execute(
    db,
  );
  if (!mode) throw Error("Missing Recovery mode");
  const since = mode.since.toISOString();
  expect(
    await manual({
      identityChoice: { action: "copy", since, objectId, clientId },
    }),
  ).toMatchObject({ status: 204 });
  const current = await instance();
  expect(await manual({ endSince: since })).toMatchObject({ status: 204 });
  return {
    previous,
    current,
    confirm: () =>
      manual({ handover: { environmentId: envId, instanceId: current } }),
  };
}
