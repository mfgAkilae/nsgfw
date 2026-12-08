import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  app,
  db,
  edit,
  post,
  session,
  tenantId,
  zone,
} from "./publication-fixture.js";

type Entry = {
  action: string;
  kind: string;
  actorId: string;
  setId: string | null;
  scopes: string[];
};

// ADR 0012 and console.md "Audit log": each entry carries its Scopes, and a
// reader sees the entries that touch theirs; a refused action is in the audit
// log. The approver of a Zone must therefore see the Commit that the Zone's
// editor tried and the tool refused, as they see that editor's edits, and the
// entry must name the Change set. Entries in the instance Scope reach only
// instance readers and admins, so the approver reads as a scoped non-admin.
it("gives a refused Commit of a scoped editor the Scopes of its Change set", async () => {
  const editorId = randomUUID(),
    approverId = randomUUID();
  for (const [id, role] of [
    [editorId, "editor"],
    [approverId, "approver"],
  ] as const)
    await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
      values(${tenantId},${"zone:" + zone.id},'user',${id}::uuid,${role},'fixture')`.execute(
      db,
    );
  const editor = await session(editorId, false),
    approver = await session(approverId, false);
  // The instance default level is four-eyes, so the Commit lacks its Approval.
  const draft = await edit(
    editor,
    "scoped-refusal",
    "Scoped refusal",
    "create",
  );
  const refused = await post(app, editor, draft);
  expect(refused.statusCode).toBe(403);

  const entries = async (cookies: typeof editor) => {
    const read = await app.inject({ url: "/api/audit-log", cookies });
    expect(read.statusCode).toBe(200);
    return read
      .json<{ entries: Entry[] }>()
      .entries.filter((e) => e.actorId === editorId);
  };
  // Control: the editor's Rule edit touches the Zone, so its approver sees it.
  const seen = await entries(approver);
  expect(seen.map((e) => e.action)).toContain("createRule");
  expect(
    seen.find((e) => e.action === "commit"),
    JSON.stringify(seen),
  ).toMatchObject({
    kind: "denied",
    setId: draft.setId,
    scopes: expect.arrayContaining(["zone:" + zone.id]) as unknown,
  });
}, 30000);
