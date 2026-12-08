import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  auditChainHealth,
  auditTransaction,
  migrate,
  openDatabase,
  verifyAuditIfDue,
} from "../src/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required for the audit hash tests.");
const root = openDatabase(url, "migrate");
let schema: string, owner: typeof root;

beforeEach(async () => {
  schema = "audit_rt_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  owner = openDatabase(scoped.href, "migrate");
  await root.schema.createSchema(schema).execute();
  await migrate(owner);
});
afterEach(async () => {
  await owner.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
});
afterAll(() => root.destroy());

async function appendAndVerify(event: {
  reason?: string;
  subject?: string;
  setId?: string;
}) {
  await auditTransaction(owner, (_trx, record) => {
    record({
      tenantId: "fixture",
      actorId: "principal",
      actor: "Fixture",
      kind: "changeSets",
      action: "approve",
      subject: event.subject ?? "fixture",
      reason: event.reason ?? "approve",
      result: "success",
      scopes: ["instance"],
      ...(event.setId && { setId: event.setId }),
    });
  });
  // A second, ordinary entry after the suspicious one.
  await auditTransaction(owner, (_trx, record) => {
    record({
      tenantId: "fixture",
      actorId: "principal",
      actor: "Fixture",
      kind: "settings",
      action: "change",
      subject: "fixture",
      reason: "after",
      result: "success",
      scopes: ["instance"],
    });
  });
  await sql`update audit_verification set request_id=gen_random_uuid()`.execute(
    owner,
  );
  await verifyAuditIfDue(owner);
  return auditChainHealth(owner);
}

it("verifies an entry whose free-text reason holds a lone UTF-16 surrogate", async () => {
  // An approval comment from a JSON body ("\ud800") reaches the audit writer as is.
  const health = await appendAndVerify({ reason: "ok \ud800 done" });
  expect(health).toMatchObject({ status: "intact", brokenId: null });
});

it("verifies an entry whose Change set ID was written in upper case", async () => {
  // The routes accept format "uuid" case-insensitively and pass req.params.id on.
  const id = randomUUID().toUpperCase();
  const health = await appendAndVerify({ setId: id, subject: id });
  expect(health).toMatchObject({ status: "intact", brokenId: null });
});

it("control: verifies an ordinary entry", async () => {
  const health = await appendAndVerify({ setId: randomUUID() });
  expect(health).toMatchObject({ status: "intact", brokenId: null });
});
