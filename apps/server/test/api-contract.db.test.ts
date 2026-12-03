import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { anyAddress, anyService } from "@nsgfw/model";
import {
  allowCommit,
  app,
  edit,
  origin,
  session,
  workspace,
  zone,
} from "./publication-fixture.js";

// A lone UTF-16 surrogate is valid JSON (RFC 8259 permits the \ud800 escape)
// and passes every Fastify body schema. PostgreSQL's jsonb input rejects it
// with SQLSTATE 22P02, which the error handler turns into a 500.
it("refuses a lone surrogate in free text with 400 and keeps the draft", async () => {
  const admin = await session(randomUUID());
  const draft = await edit(admin, "r1", "One", "create");
  const before = await workspace(admin);
  const rule = {
    id: "r2",
    name: "Two",
    action: "deny",
    source: [zone.id],
    destination: [anyAddress.id],
    service: [anyService.id],
    owner: { kind: "group", id: "net" },
    enabled: true,
    ticketReference: "",
    comment: "",
  };
  const statuses: Record<string, number> = {};
  for (const [field, value] of [
    ["name", "Two \ud800"],
    ["comment", "\udfff"],
    ["ticketReference", "NET-\ud800"],
  ] as const) {
    const response = await app.inject({
      method: "PUT",
      url: "/api/rules/r2",
      cookies: admin,
      headers: { origin },
      payload: {
        token: before.token,
        verb: "create",
        rule: { ...rule, [field]: value },
      },
    });
    statuses["rule " + field] = response.statusCode;
  }
  const folder = await app.inject({
    method: "POST",
    url: "/api/folders/actions",
    cookies: admin,
    headers: { origin },
    payload: { token: before.token, action: "create", name: "Folder \ud800" },
  });
  statuses.folder = folder.statusCode;
  const settings = await app.inject({
    method: "PATCH",
    url: "/api/instance/settings",
    cookies: admin,
    headers: { origin },
    payload: { accessContact: "\ud800" },
  });
  statuses.settings = settings.statusCode;
  expect(statuses).toEqual({
    "rule name": 400,
    "rule comment": 400,
    "rule ticketReference": 400,
    folder: 400,
    settings: 400,
  });
  const after = await workspace(admin);
  expect(after.changeSet?.revision).toBe(draft.revision);
  expect(after.rules.map((r) => r.id)).toEqual(["r1"]);
});

// ajv-formats accepts a leap second (23:59:60Z) as date-time, JavaScript's
// Date does not: new Date() gives Invalid Date and the query fails.
it("answers a leap-second audit filter without a 500", async () => {
  const admin = await session(randomUUID());
  for (const name of ["from", "to"]) {
    const response = await app.inject({
      url: "/api/audit-log?" + name + "=2026-12-31T23%3A59%3A60Z",
      cookies: admin,
    });
    expect(response.statusCode, name).toBeLessThan(500);
  }
});

// The date-time format admits year 0000, which PostgreSQL timestamptz
// refuses (22008).
it("answers a schedule time outside the database's date range without a 500", async () => {
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const draft = await edit(admin, "ranged", "Ranged", "create");
  const response = await app.inject({
    url: "/api/versions/schedule",
    method: "POST",
    cookies: admin,
    headers: { origin },
    payload: { ...draft, schedule: { at: "0000-01-01T00:00:00Z" } },
  });
  expect(response.statusCode, response.body).toBeLessThan(500);
});
