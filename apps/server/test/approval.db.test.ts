import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  app,
  replica,
  db,
  edit,
  envId,
  origin,
  post,
  session,
  zone,
  type Cookies,
} from "./publication-fixture.js";

const put = (cookies: Cookies, url: string, payload: object) =>
  app.inject({ method: "PUT", url, headers: { origin }, cookies, payload });
it("inherits scoped levels, checks parent authority to loosen, and rechecks the approval after revocation", async () => {
  const admin = await session(randomUUID()),
    id = randomUUID(),
    reviewer = await session(id, false);
  const env = "environment:" + envId,
    target = "zone:" + zone.id;
  const grant = (role: string) =>
    put(admin, "/api/access/assignments", {
      scope: env,
      principalId: id,
      kind: "user",
      role,
    });
  const level = (user: Cookies, scope: string, level: string | null) =>
    put(user, "/api/access/approval-level", { scope, level });
  expect(
    (await put(admin, "/api/instance/approval", { level: "none" })).statusCode,
  ).toBe(204);
  expect((await grant("admin")).statusCode).toBe(204);
  expect((await level(reviewer, env, "four-eyes")).statusCode).toBe(204);
  expect((await level(reviewer, env, "approver")).statusCode).toBe(403);
  expect((await level(reviewer, target, "approver")).statusCode).toBe(204);
  expect((await level(admin, target, null)).statusCode).toBe(204);
  const tree = await app.inject({ url: "/api/access", cookies: reviewer });
  expect(tree.json().nodes).toContainEqual(
    expect.objectContaining({
      key: target,
      approvalLevel: null,
      effectiveApprovalLevel: "four-eyes",
    }),
  );
  const draft = await edit(admin, "scoped", "Scoped", "create");
  const path = "/api/change-sets/" + draft.setId;
  const list = (
    await app.inject({ url: "/api/change-sets", cookies: admin })
  ).json<{ token: string }>();
  expect(
    (
      await put(admin, path + "/details", {
        token: list.token,
        description: "Scoped approval",
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  const decision = (cookies: Cookies, decision: string) =>
    app.inject({
      method: "POST",
      url: path + "/decision",
      cookies,
      headers: { origin },
      payload: { revision: draft.revision, decision },
    });
  expect((await decision(admin, "submit")).statusCode).toBe(204);
  expect((await decision(admin, "approve")).statusCode).toBe(403);
  expect((await grant("approver")).statusCode).toBe(204);
  await sql`update auth_session set auth_time=clock_timestamp()-interval '16 minutes' where object_id=${id}`.execute(
    db,
  );
  expect((await decision(reviewer, "approve")).statusCode).toBe(428);
  const fresh = await session(id, false);
  const review = await app.inject({
    url: path + "/previews/" + draft.revision,
    cookies: fresh,
  });
  expect(review.statusCode, review.body).toBe(200);
  expect((await decision(fresh, "approve")).statusCode).toBe(204);
  const current = await app.inject({
    url: "/api/change-sets/current/preview",
    cookies: admin,
  });
  const request = { ...draft, token: current.json<{ token: string }>().token };
  expect((await grant("viewer")).statusCode).toBe(204);
  expect((await post(replica, admin, request)).json()).toEqual({
    reason: "approvalRequired",
  });
  expect((await grant("approver")).statusCode).toBe(204);
  const published = await post(replica, admin, request);
  expect(published.statusCode, published.body).toBe(201);
}, 30000);
