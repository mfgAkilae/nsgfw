import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import type { AuditEntry } from "@nsgfw/db";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  addSecondZone,
  allowCommit,
  app,
  db,
  edit,
  envId,
  origin,
  post,
  readyPreview,
  session,
  vnetId,
  workspace,
  zone,
  type Cookies,
} from "./publication-fixture.js";

const call = (
  cookies: Cookies,
  method: "GET" | "POST" | "PUT",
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
const refusal = { reason: "hiddenContent" };
const hidden = { source: ["hidden"], destination: ["hidden"] };

/** An editor of the whole instance, and one whose Role covers `edge` only. */
async function people() {
  await addSecondZone("hidden", undefined, true);
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const id = randomUUID();
  const scoped = await session(id, false);
  const granted = await call(owner, "PUT", "/api/access/assignments", {
    scope: "zone:" + zone.id,
    principalId: id,
    kind: "user",
    role: "editor",
  });
  expect(granted.statusCode, granted.body).toBe(204);
  return { owner, scoped, id };
}
async function publish(cookies: Cookies) {
  await readyPreview(cookies);
  const { token, changeSet } = await workspace(cookies);
  if (!changeSet) throw new Error("Missing Change set");
  const result = await post(app, cookies, {
    setId: changeSet.id,
    revision: changeSet.revision,
    token,
    description: "Scoped history",
  });
  expect(result.statusCode, result.body).toBe(201);
}
async function folderAction(cookies: Cookies, payload: object) {
  const { token } = await workspace(cookies);
  const result = await call(cookies, "POST", "/api/folders/actions", {
    ...payload,
    token,
  });
  expect(result.statusCode, result.body).toBe(200);
  return result.json<RuleWorkspace>();
}
async function expectRefused(
  cookies: Cookies,
  path: string,
  head: number,
  zoneIds: string[] = [],
) {
  const before = await workspace(cookies);
  if (!zoneIds.length) {
    const plan = await call(cookies, "GET", "/api/versions/" + path);
    expect(plan.statusCode, plan.body).toBe(403);
    expect(plan.json()).toEqual(refusal);
  }
  const result = await call(cookies, "POST", "/api/versions/" + path, {
    head,
    zoneIds,
  });
  expect(result.statusCode, result.body).toBe(403);
  expect(result.json()).toEqual(refusal);
  expect(await workspace(cookies)).toEqual(before);
}

it("refuses a Restore or Revert that touches Rules outside the reader's Coverage", async () => {
  const { owner, scoped, id } = await people();
  await edit(owner, "other", "Other secret", "create", hidden, false);
  await edit(owner, "secret", "Secret one", "create", hidden);
  await publish(owner);
  await edit(owner, "secret", "Secret two", "edit", hidden);
  await publish(owner);
  for (const path of ["2/revert", "1/restore", "0/restore"])
    await expectRefused(scoped, path, 2);
  const { entries } = (
    await call(owner, "GET", "/api/audit-log?kind=denied")
  ).json<{ entries: AuditEntry[] }>();
  expect(entries.filter((entry) => entry.actorId === id)).toContainEqual(
    expect.objectContaining({
      action: "revertCommit",
      subject: "V2 on V2",
      reason: refusal.reason,
      result: "HTTP 403",
    }),
  );
  // The same Commit stays revertible for a person who reads the Rule.
  const reverted = await call(owner, "POST", "/api/versions/2/revert", {
    head: 2,
    zoneIds: [],
  });
  expect(reverted.statusCode, reverted.body).toBe(201);
}, 60_000);

it("refuses to bring back a former content that lay outside the reader's Coverage", async () => {
  const { owner, scoped } = await people();
  await edit(owner, "moved", "Former secret", "create", hidden);
  await publish(owner);
  await edit(owner, "moved", "Now shared", "edit");
  await publish(owner);
  expect((await workspace(scoped)).rules.map((r) => r.name)).toEqual([
    "Now shared",
  ]);
  await expectRefused(scoped, "2/revert", 2);
}, 60_000);

it("widens the view after an allowed Revert no further than an ordinary edit", async () => {
  const { owner, scoped } = await people();
  const shared = {
    source: ["hidden"],
    destination: [zone.id],
    action: "allow" as const,
  };
  await edit(owner, "top", "Top", "create", {}, false);
  await edit(owner, "overlapping", "Overlapping", "create", hidden, false);
  // A Folder of hidden Rules shifts when a readable Rule moves above it.
  const { folders } = await folderAction(owner, {
    action: "create",
    name: "Hidden Folder",
  });
  await folderAction(owner, {
    action: "place",
    ids: ["overlapping"],
    folderId: folders?.[0]?.id,
  });
  await edit(owner, "shared", "Shared one", "create", shared);
  await publish(owner);
  await edit(owner, "shared", "Shared two", "edit", shared, false);
  const { token } = await workspace(owner);
  const moved = await call(owner, "POST", "/api/rules/actions", {
    token,
    verb: "move",
    ids: ["shared"],
    target: "top",
    side: "after",
  });
  expect(moved.statusCode, moved.body).toBe(200);
  await publish(owner);
  const view = async () => {
    const { rules, throughChangeSet } = await workspace(scoped);
    return { rules: rules.map(({ id, name }) => [id, name]), throughChangeSet };
  };
  await edit(scoped, "shared", "Shared one", "edit", shared, false);
  const ordinary = await view();
  const discarded = await app.inject({
    method: "DELETE",
    url: "/api/change-sets/current",
    cookies: scoped,
    headers: { origin },
    payload: { token: (await workspace(scoped)).token },
  });
  expect(discarded.statusCode, discarded.body).toBe(204);
  const plan = await call(scoped, "GET", "/api/versions/2/revert");
  expect(plan.statusCode, plan.body).toBe(200);
  expect(plan.body).not.toContain("Hidden Folder");
  const reverted = await call(scoped, "POST", "/api/versions/2/revert", {
    head: 2,
    zoneIds: [],
  });
  expect(reverted.statusCode, reverted.body).toBe(201);
  expect(await view()).toEqual(ordinary);
}, 60_000);

it("refuses a Restore or Revert that touches a hidden Folder or hidden Zone settings", async () => {
  const { owner, scoped } = await people();
  await edit(owner, "secret", "Secret", "create", hidden, false);
  const { folders } = await folderAction(owner, {
    action: "create",
    name: "Hidden Folder",
  });
  const folder = folders?.[0]?.id;
  await folderAction(owner, {
    action: "place",
    ids: ["secret"],
    folderId: folder,
  });
  await publish(owner);
  await folderAction(owner, { action: "rename", id: folder, name: "Renamed" });
  await publish(owner);
  await expectRefused(scoped, "2/revert", 2);
  await expectRefused(scoped, "1/restore", 2);

  const { value } = (
    await call(owner, "GET", "/api/zones/hidden/settings")
  ).json<{ value: object }>();
  const saved = await call(owner, "PUT", "/api/zones/hidden/settings", {
    token: (await workspace(owner)).token,
    value: { ...value, egressPosture: "destination-enforced" },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  await publish(owner);
  await expectRefused(scoped, "3/revert", 3);
}, 60_000);

/** Record Version 1 with the translation facts of Version 0. */
async function nextVersion() {
  await db.insertInto("rule_base_version").values({ number: 1 }).execute();
  await db
    .insertInto("legacy_version_translation")
    .columns(["version", "inventory", "nsgs", "usage"])
    .expression((eb) =>
      eb
        .selectFrom("legacy_version_translation")
        .select((row) => [
          row.lit(1).as("version"),
          "inventory",
          "nsgs",
          "usage",
        ])
        .where("version", "=", 0),
    )
    .execute();
}

it("refuses the chosen removal of a hidden Zone and shows it without its subnet", async () => {
  const { owner, scoped } = await people();
  await nextVersion();
  await db
    .updateTable("rule_base_value")
    .set({ first_version: 1 })
    .where("kind", "=", "zone")
    .where("id", "=", "hidden")
    .execute();
  const plan = await call(scoped, "GET", "/api/versions/0/restore");
  expect(plan.json()).toMatchObject({
    zones: [{ id: "hidden", name: "Second", verb: "delete" }],
  });
  expect(plan.body).not.toContain("subnet");
  await expectRefused(scoped, "0/restore", 1, ["hidden"]);
  const allowed = await call(owner, "POST", "/api/versions/0/restore", {
    head: 1,
    zoneIds: ["hidden"],
  });
  expect(allowed.statusCode, allowed.body).toBe(201);
}, 60_000);

it("refuses a Restore that touches a Managed ASG with members outside the reader's Coverage", async () => {
  const { scoped } = await people();
  await nextVersion();
  const nic = vnetId.replace(
    "virtualnetworks/estate",
    "networkinterfaces/payroll",
  );
  const managed = {
    kind: "managedAsg",
    id: "payroll",
    name: "Payroll",
    workloads: [
      {
        id: nic,
        kind: "nic",
        name: "payroll",
        environmentId: envId,
        vnetId,
        addresses: [{ subnetId: zone.subnetId + "-b", address: "10.0.1.4" }],
      },
    ],
  };
  await sql`insert into rule_base_value(kind,id,first_version,value,managed_asg)
    values('managedAddress',${managed.id},1,${JSON.stringify({ id: managed.id })}::jsonb,${JSON.stringify(managed)}::jsonb)`.execute(
    db,
  );
  await expectRefused(scoped, "0/restore", 1);
}, 60_000);
