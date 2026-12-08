import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  addSecondZone,
  allowCommit,
  app,
  edit,
  origin,
  post,
  session,
  workspace,
  zone,
} from "./publication-fixture.js";

it("hides a Version outside a scoped viewer's Coverage like the audit log does", async () => {
  await addSecondZone("hidden", undefined, true);
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const draft = await edit(admin, "secret", "Payroll database", "create", {
    source: ["hidden"],
    destination: ["hidden"],
  });
  const current = await workspace(admin);
  const committed = await post(app, admin, {
    ...draft,
    token: current.token,
    revision: current.changeSet?.revision ?? draft.revision,
    ticket: "HR-7",
  });
  expect(committed.statusCode, committed.body).toBe(201);
  const viewerId = randomUUID();
  const viewer = await session(viewerId, false);
  const grant = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    cookies: admin,
    headers: { origin },
    payload: {
      scope: "zone:" + zone.id,
      principalId: viewerId,
      kind: "user",
      role: "viewer",
    },
  });
  expect(grant.statusCode).toBe(204);
  // The read filter already hides this Commit in the audit log and the Rule base.
  const audit = await app.inject({ url: "/api/audit-log", cookies: viewer });
  expect(audit.statusCode).toBe(200);
  expect(audit.body).not.toContain("Payroll database");
  const rules = await app.inject({ url: "/api/rule-base", cookies: viewer });
  expect(rules.body).not.toContain("Payroll database");
  const versions = await app.inject({ url: "/api/versions", cookies: viewer });
  expect(versions.statusCode).toBe(200);
  expect(versions.body).not.toContain("Payroll database");
  expect(versions.body).not.toContain("HR-7");
  expect(versions.body).not.toContain(draft.setId);
});
