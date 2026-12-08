import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import {
  databaseUrlForWorker,
  migrateJobQueue,
  startInstanceWorker,
  publishScheduledCommits,
  type DeploymentPrecheck,
} from "@nsgfw/db";
import {
  app,
  db,
  edit,
  origin,
  session,
  tenantId,
  options,
  readyPreview,
  approvalKey,
  type Cookies,
} from "./publication-fixture.js";

const future = () => new Date(Date.now() + 3600000).toISOString();
function call(
  cookies: Cookies,
  method: "GET" | "PUT" | "POST" | "DELETE",
  url: string,
  payload?: object,
) {
  return app.inject({
    method,
    url,
    cookies,
    headers: { origin },
    ...(payload && { payload }),
  });
}
async function current(cookies: Cookies) {
  return (await call(cookies, "GET", "/api/change-sets/current/preview")).json<{
    setId: string;
    revision: number;
    token: string;
    schedule?: { id: string; at: string };
  }>();
}
async function manage(
  cookies: Cookies,
  method: "PUT" | "POST" | "DELETE",
  path: string,
  fields: object = {},
) {
  const { token } = (await call(cookies, "GET", "/api/change-sets")).json<{
    token: string;
  }>();
  const result = await call(cookies, method, "/api/change-sets" + path, {
    token,
    ...fields,
  });
  expect(result.statusCode, result.body).toBe(204);
}
const tick = (check: DeploymentPrecheck) =>
  publishScheduledCommits(db, { tenantId, paths: options.paths }, check);
const due = (setId: string) =>
  sql`update scheduled_commit set due_at=clock_timestamp() where set_id=${setId}`.execute(
    db,
  );
const notices = async (cookies: Cookies) =>
  (await call(cookies, "GET", "/api/change-sets/schedule-notices")).json<
    unknown[]
  >();

it("keeps a reviewed Change set Approved on scheduled Stage 1 failure and delivers once to the coeditor and owner", async () => {
  const owner = await session(randomUUID()),
    coId = randomUUID(),
    co = await session(coId),
    reviewer = await session(randomUUID()),
    other = await session(randomUUID());
  await sql`update instance_commit_policy set sharing_enabled=true`.execute(db);
  const draft = await edit(owner, "scheduled", "Scheduled", "create"),
    path = "/" + draft.setId;
  await manage(owner, "PUT", path + "/details", {
    description: "Scheduled check",
    ticket: "",
  });
  await manage(owner, "PUT", path + "/co-editors/" + coId);
  await manage(co, "PUT", path + "/current");
  for (const [cookies, decision] of [
    [owner, "submit"],
    [reviewer, "approve"],
  ] as const)
    expect(
      (
        await call(cookies, "POST", "/api/change-sets" + path + "/decision", {
          revision: draft.revision,
          decision,
          ...(decision === "approve" && {
            approvalKey: await approvalKey(
              cookies,
              "/api/change-sets" + path,
              draft.revision,
            ),
          }),
        })
      ).statusCode,
    ).toBe(204);
  const request = {
    ...draft,
    token: (await current(co)).token,
    schedule: { at: future() },
  };
  expect((await call(co, "POST", "/api/versions", request)).statusCode).toBe(
    400,
  );
  const schedule = () => call(co, "POST", "/api/versions/schedule", request);
  expect(
    (await call(other, "POST", "/api/versions/schedule", request)).statusCode,
  ).toBe(404);
  expect((await schedule()).statusCode).toBe(202);
  const first = (await current(co)).schedule;
  if (!first) throw Error("Missing schedule");
  expect((await schedule()).statusCode).toBe(202);
  expect((await current(co)).schedule?.id).toBe(first.id);
  expect(
    (
      await call(
        other,
        "DELETE",
        "/api/change-sets" + path + "/schedule/" + first.id,
      )
    ).statusCode,
  ).toBe(403);
  const move = await call(co, "POST", "/api/versions/schedule", {
    ...request,
    schedule: {
      previousId: first.id,
      at: new Date(Date.now() + 7200000).toISOString(),
    },
  });
  expect(move.statusCode, move.body).toBe(202);
  expect(
    (
      await call(
        owner,
        "DELETE",
        "/api/change-sets" + path + "/schedule/" + first.id,
      )
    ).statusCode,
  ).toBe(409);
  await manage(co, "POST", ""); // A personal selection is unrelated to the scheduled set.
  const check = vi.fn<DeploymentPrecheck>(() =>
    Promise.resolve("fixture denied"),
  );
  await tick(check);
  expect(check).not.toHaveBeenCalled();
  await due(draft.setId);
  await sql`update instance_recovery set check_pending=true`.execute(db);
  await tick(check);
  expect(check).not.toHaveBeenCalled();
  await sql`update instance_recovery set check_pending=false,checked_at=clock_timestamp()`.execute(
    db,
  );
  await Promise.all([tick(check), tick(check)]);
  expect(check).toHaveBeenCalledTimes(1);
  expect(check.mock.calls[0]?.[1]).toMatchObject({
    stage: "commit",
    setId: draft.setId,
  });
  expect((await current(owner)).schedule).toBeUndefined();
  expect(
    (await call(owner, "GET", "/api/change-sets/reviews")).json(),
  ).toMatchObject([{ id: draft.setId, state: "approved" }]);
  for (const recipient of [owner, co])
    expect(await notices(recipient)).toMatchObject([
      { setId: draft.setId, reason: "precheckFailed" },
    ]);
  expect(await notices(other)).toEqual([]);
  expect(await notices(reviewer)).toEqual([]);
  expect(
    (
      await sql`select from version_commit where set_id=${draft.setId}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
}, 30000);

it("rechecks a scoped committer during Stage 1 and fences a moved or cancelled job", async () => {
  const owner = await session(randomUUID()),
    id = randomUUID(),
    co = await session(id, false);
  await call(owner, "PUT", "/api/instance/approval", { level: "none" });
  await sql`update instance_commit_policy set sharing_enabled=true`.execute(db);
  async function role(role: string) {
    expect(
      (
        await call(owner, "PUT", "/api/access/assignments", {
          scope: "zone:edge",
          principalId: id,
          kind: "user",
          role,
        })
      ).statusCode,
    ).toBe(204);
  }
  await role("editor");
  const draft = await edit(owner, "late", "Late changes", "create");
  await manage(owner, "PUT", "/" + draft.setId + "/co-editors/" + id);
  await manage(co, "PUT", "/" + draft.setId + "/current");
  const schedule = async () => {
    const r = await call(co, "POST", "/api/versions/schedule", {
      ...draft,
      token: (await current(co)).token,
      schedule: { at: future() },
    });
    expect(r.statusCode, r.body).toBe(202);
    await due(draft.setId);
  };
  await schedule();
  await tick(async () => {
    await role("viewer");
    return null;
  });
  expect(await notices(co)).toMatchObject([{ reason: "editorRequired" }]);
  await role("editor");
  await schedule();
  const cancel = (await current(owner)).schedule;
  if (!cancel) throw Error("Missing schedule");
  await tick(async () => {
    expect(
      (
        await call(
          owner,
          "DELETE",
          "/api/change-sets/" + draft.setId + "/schedule/" + cancel.id,
        )
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await call(
          owner,
          "DELETE",
          "/api/change-sets/" + draft.setId + "/schedule/" + cancel.id,
        )
      ).statusCode,
    ).toBe(204);
    return null;
  });
  expect(await notices(co)).toHaveLength(1);
  await schedule();
  const queue = "scheduled_" + randomUUID().replaceAll("-", "");
  const url = databaseUrlForWorker(db);
  await migrateJobQueue(url, queue);
  try {
    const stop = await startInstanceWorker(
      url,
      {
        permissions: () => Promise.resolve(),
        scheduledCommits: () => tick(options.commitPrecheck),
      },
      queue,
    );
    try {
      await expect
        .poll(
          async () =>
            (
              await sql<{
                actor_id: string;
              }>`select actor_id from version_commit where set_id=${draft.setId}`.execute(
                db,
              )
            ).rows,
          { timeout: 12000 },
        )
        .toEqual([{ actor_id: id }]);
    } finally {
      await stop();
    }
  } finally {
    await db.schema.dropSchema(queue).cascade().execute();
  }
  expect(await notices(co)).toHaveLength(1);
}, 30000);

it("keeps a scheduled Commit until the last covering Approval is withdrawn", async () => {
  const owner = await session(randomUUID());
  const firstReviewer = await session(randomUUID());
  const secondReviewer = await session(randomUUID());
  const draft = await edit(
    owner,
    "scheduled-review",
    "Scheduled review",
    "create",
  );
  const path = "/api/change-sets/" + draft.setId;
  await manage(owner, "PUT", "/" + draft.setId + "/details", {
    description: "Reviewed scheduled Change set",
    ticket: "",
  });
  const decision = async (
    cookies: Cookies,
    action: "submit" | "approve" | "withdraw",
  ) => {
    const response = await call(cookies, "POST", path + "/decision", {
      revision: draft.revision,
      decision: action,
      ...(action === "approve" && {
        approvalKey: await approvalKey(cookies, path, draft.revision),
      }),
    });
    expect(response.statusCode, response.body).toBe(204);
  };
  await decision(owner, "submit");
  await decision(firstReviewer, "approve");
  await decision(secondReviewer, "approve");

  const at = future();
  const response = await call(owner, "POST", "/api/versions/schedule", {
    ...draft,
    token: (await current(owner)).token,
    schedule: { at },
  });
  expect(response.statusCode, response.body).toBe(202);
  const schedule = (await current(owner)).schedule;
  expect(schedule?.id).toEqual(expect.any(String));
  expect(Date.parse(schedule?.at ?? "")).toBe(Date.parse(at));

  async function expectState(state: "approved" | "submitted") {
    const listing = await call(owner, "GET", "/api/change-sets?all=true");
    expect(listing.statusCode).toBe(200);
    expect(listing.json<{ all: unknown[] }>().all).toContainEqual(
      expect.objectContaining({ id: draft.setId, state }),
    );
  }
  await decision(firstReviewer, "withdraw");
  await expectState("approved");
  expect((await current(owner)).schedule).toEqual(schedule);

  await decision(secondReviewer, "withdraw");
  await expectState("submitted");
  expect((await current(owner)).schedule).toBeUndefined();
});

it("preserves schedules and Approvals for metadata and Folder layout until an ordinary edit", async () => {
  const owner = await session(randomUUID()),
    reviewer = await session(randomUUID());
  const observerId = randomUUID();
  const observer = await session(observerId, false);
  expect(
    (
      await call(owner, "PUT", "/api/access/assignments", {
        scope: "instance",
        kind: "user",
        principalId: observerId,
        role: "editor",
      })
    ).statusCode,
  ).toBe(204);
  const draft = await edit(owner, "edit-lifecycle", "Lifecycle", "create");
  await manage(owner, "PUT", "/" + draft.setId + "/details", {
    description: "Reviewed",
    ticket: "OPS",
  });
  for (const [cookies, decision] of [
    [owner, "submit"],
    [reviewer, "approve"],
  ] as const) {
    expect(
      (
        await call(
          cookies,
          "POST",
          "/api/change-sets/" + draft.setId + "/decision",
          {
            revision: draft.revision,
            decision,
            ...(decision === "approve" && {
              approvalKey: await approvalKey(
                cookies,
                "/api/change-sets/" + draft.setId,
                draft.revision,
              ),
            }),
          },
        )
      ).statusCode,
    ).toBe(204);
    const listing = await call(observer, "GET", "/api/change-sets?all=true");
    expect(listing.statusCode).toBe(200);
    expect(listing.json<{ all: unknown[] }>().all).toContainEqual(
      expect.objectContaining({
        id: draft.setId,
        state: decision === "submit" ? "submitted" : "approved",
        yours: false,
        selectable: false,
      }),
    );
    expect(
      (await call(observer, "GET", "/api/change-sets/reviews")).json(),
    ).toEqual([]);
  }
  const r = await call(owner, "POST", "/api/versions/schedule", {
    ...draft,
    token: (await current(owner)).token,
    schedule: { at: future() },
  });
  expect(r.statusCode, r.body).toBe(202);
  const first = (await current(owner)).schedule;
  await manage(owner, "PUT", "/" + draft.setId + "/details", {
    description: "Renamed after Approval",
    ticket: "OPS-129",
  });
  const updated = (await current(owner)).schedule;
  expect(updated?.at).toBe(first?.at);
  expect(updated?.id).not.toBe(first?.id);
  const comparison = await call(
    owner,
    "GET",
    "/api/change-sets/" + draft.setId + "/previews/" + String(draft.revision),
  );
  expect(comparison.statusCode, comparison.body).toBe(200);
  expect(
    comparison.json<{ approvalChanges: unknown[] }>().approvalChanges,
  ).toContainEqual(
    expect.objectContaining({
      description: "Reviewed",
      ticket: "OPS",
      currentDescription: "Renamed after Approval",
      currentTicket: "OPS-129",
    }),
  );
  const folder = await call(owner, "POST", "/api/folders/actions", {
    token: (await current(owner)).token,
    action: "create",
    name: "Layout",
  });
  expect(folder.statusCode, folder.body).toBe(200);
  await readyPreview(owner);
  expect((await current(owner)).schedule).toEqual(updated);
  await edit(owner, "edit-lifecycle", "Changed", "edit");
  expect((await current(owner)).schedule).toBeUndefined();
  expect((await call(owner, "GET", "/api/change-sets/reviews")).json()).toEqual(
    [],
  );
}, 30000);
