import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { anyService } from "@nsgfw/model";
import {
  app,
  addSecondZone,
  db,
  envId,
  origin,
  restartServer,
  session,
  type Cookies,
} from "./publication-fixture.js";

const call = (
  cookies: Cookies,
  method: "GET" | "PUT" | "POST" | "DELETE",
  url: string,
  payload?: object,
) =>
  app.inject({
    method,
    url,
    cookies,
    headers: { origin },
    ...(payload && { payload }),
  });
const workspace = async (cookies: Cookies) =>
  (await call(cookies, "GET", "/api/rule-base")).json<{
    token: string;
    changeSet: { id: string; revision: number } | null;
  }>();
async function revision(setId: string) {
  return (
    await db
      .selectFrom("change_set")
      .select("revision")
      .where("id", "=", setId)
      .executeTakeFirstOrThrow()
  ).revision;
}
async function ready(cookies: Cookies, setId: string) {
  let body: { artifact?: { status?: string }; approvalKey?: string } = {};
  await expect
    .poll(
      async () => {
        const r = await call(
          cookies,
          "GET",
          "/api/change-sets/" +
            setId +
            "/previews/" +
            String(await revision(setId)),
        );
        body = r.statusCode === 200 && r.body ? r.json() : {};
        return body.artifact?.status;
      },
      { timeout: 10000 },
    )
    .toBe("ready");
  return body;
}
async function createRule(
  cookies: Cookies,
  id: string,
  source = ["edge"],
  destination = ["core"],
) {
  const { token } = await workspace(cookies);
  const r = await call(cookies, "PUT", "/api/rules/" + id, {
    verb: "create",
    token,
    rule: {
      id,
      name: id,
      action: "allow",
      source,
      destination,
      service: [anyService.id],
      owner: { kind: "group", id: "net" },
      enabled: true,
      ticketReference: "",
      comment: "",
    },
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json<{ changeSet: { id: string } }>().changeSet.id;
}
async function submit(cookies: Cookies, setId: string) {
  const { token } = (await call(cookies, "GET", "/api/change-sets")).json<{
    token: string;
  }>();
  expect(
    (
      await call(cookies, "PUT", "/api/change-sets/" + setId + "/details", {
        token,
        description: "Change " + setId,
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  await ready(cookies, setId);
  const r = await call(
    cookies,
    "POST",
    "/api/change-sets/" + setId + "/decision",
    {
      revision: await revision(setId),
      decision: "submit",
    },
  );
  expect(r.statusCode, r.body).toBe(204);
}
async function approve(cookies: Cookies, setId: string) {
  const { approvalKey } = await ready(cookies, setId);
  return call(cookies, "POST", "/api/change-sets/" + setId + "/decision", {
    revision: await revision(setId),
    decision: "approve",
    approvalKey,
  });
}

async function people() {
  await addSecondZone("core", "destination-enforced", true);
  const adminId = randomUUID();
  const admin = await session(adminId);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const persons: Cookies[] = [];
  for (const id of ids) {
    persons.push(await session(id, false));
    expect(
      (
        await call(admin, "PUT", "/api/access/assignments", {
          scope: "environment:" + envId,
          principalId: id,
          kind: "user",
          role: "approver",
        })
      ).statusCode,
    ).toBe(204);
  }
  for (const zone of ["edge", "core"])
    expect(
      (
        await call(admin, "PUT", "/api/access/approval-level", {
          scope: "zone:" + zone,
          level: "approver",
        })
      ).statusCode,
    ).toBe(204);
  return [...persons, admin] as [Cookies, Cookies, Cookies, Cookies];
}

it.each([
  ["pending", true],
  ["ready (control)", false],
])(
  "keeps an Approved Change set Approved and scheduled after a Folder edit made while its rebased Preview is %s",
  async (_, hold) => {
    const [a, b, c] = await people();
    // Mine changes only Zone edge, theirs only Zone core.
    const mine = await createRule(a, "mine", ["core"], ["edge"]);
    await submit(a, mine);
    expect((await approve(c, mine)).statusCode).toBe(204);
    const minePreview = (
      await call(a, "GET", "/api/change-sets/current/preview")
    ).json<{
      token: string;
      revision: number;
    }>();
    const scheduled = await call(a, "POST", "/api/versions/schedule", {
      setId: mine,
      revision: minePreview.revision,
      token: minePreview.token,
      description: "Mine",
      schedule: { at: new Date(Date.now() + 3600000).toISOString() },
    });
    expect(scheduled.statusCode, scheduled.body).toBe(202);
    const theirs = await createRule(b, "theirs", ["core"], ["core"]);
    await submit(b, theirs);
    expect((await approve(c, theirs)).statusCode).toBe(204);
    const cur = (
      await call(b, "GET", "/api/change-sets/current/preview")
    ).json<{
      token: string;
      revision: number;
    }>();
    // Hold the Preview workers, as a busy worker pool does, so the rebased Preview is still pending.
    if (hold) {
      await restartServer("replica", { previewWorkers: 0 });
      await restartServer("app", { previewWorkers: 0 });
    }
    const committed = await call(b, "POST", "/api/versions", {
      setId: theirs,
      revision: cur.revision,
      token: cur.token,
      description: "Theirs",
    });
    expect(committed.statusCode, committed.body).toBe(201);
    const approvals = async () =>
      (
        await sql<{
          scope: string;
        }>`select scope from change_set_approval where set_id=${mine} and invalidated_at is null`.execute(
          db,
        )
      ).rows;
    // The clean Rebase keeps the Approval of edge: theirs changed only core.
    expect(await approvals()).toEqual([{ scope: "zone:edge" }]);
    if (!hold) await ready(a, mine);
    await folder(a, "Tidy");
    // console.md lifecycle: a Folder edit changes neither the state nor the Approvals nor the schedule.
    expect(await approvals()).toEqual([{ scope: "zone:edge" }]);
    expect(
      (
        await sql`select set_id from scheduled_commit where set_id=${mine}`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(1);
  },
  60000,
);

async function folder(cookies: Cookies, name: string) {
  const { token } = await workspace(cookies);
  const r = await call(cookies, "POST", "/api/folders/actions", {
    token,
    action: "create",
    name,
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json<{ changeSet: { id: string } }>().changeSet.id;
}
