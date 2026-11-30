import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import { splitRoleGrants } from "../../../scripts/split-role-grants.ts";
import {
  address,
  app,
  addSecondZone,
  approvalKey,
  db,
  edit,
  envId,
  origin,
  readyPreview,
  restartServer,
  schema,
  session,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";
import { policyGate } from "../src/policy-precheck.js";
import {
  openDatabase,
  runArmDeployment,
  waivedPolicyKeys,
  type ArmWrite,
} from "@nsgfw/db";

interface Finding {
  resourceId: string;
  assignmentId: string;
  displayName: string;
  effect: string;
  ruleName: null;
  reason: string;
}
interface CheckedFinding extends Finding {
  key: string;
  waiver?: { reason: string; grantedBy: string; grantedAt: string };
}
const deny = (assignment: string, resourceId = zone.managedNsgId): Finding => ({
  resourceId,
  assignmentId:
    "/providers/Microsoft.Authorization/policyAssignments/" + assignment,
  displayName: "Guardrail " + assignment,
  effect: "Deny",
  ruleName: null,
  reason: "Denied by " + assignment,
});

// One mutable Azure Policy answer serves the Review, Submit and both stages.
let findings: Finding[] = [];
const planned = vi.fn(() =>
  Promise.resolve({
    blocked: findings.some((f) =>
      ["deny", "denyaction"].includes(f.effect.toLowerCase()),
    ),
    findings,
  }),
);
const gate = policyGate(planned, (context) => waivedPolicyKeys(db, context));
async function policyServer() {
  findings = [];
  await restartServer("app", {
    checkPlannedPolicies: planned,
    commitPrecheck: gate,
  });
}

const setPath = (setId: string) => "/api/change-sets/" + setId;
async function check(cookies: Cookies, setId: string, revision: number) {
  const response = await app.inject({
    method: "POST",
    url: setPath(setId) + "/previews/" + String(revision) + "/policy-check",
    headers: { origin },
    cookies,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{
    blocked: boolean;
    canWaive: boolean;
    findings: CheckedFinding[];
  }>();
}
const grant = (
  cookies: Cookies,
  setId: string,
  payload: { revision: number; key: string; reason?: string },
) =>
  app.inject({
    method: "POST",
    url: setPath(setId) + "/precheck-waivers",
    headers: { origin },
    cookies,
    payload,
  });
const withdraw = (cookies: Cookies, setId: string, key: string) =>
  app.inject({
    method: "DELETE",
    url: setPath(setId) + "/precheck-waivers/" + key,
    headers: { origin },
    cookies,
  });
const decide = async (
  cookies: Cookies,
  setId: string,
  revision: number,
  decision: "submit" | "approve",
) =>
  app.inject({
    method: "POST",
    url: setPath(setId) + "/decision",
    headers: { origin },
    cookies,
    payload: {
      decision,
      revision,
      ...(decision === "approve" && {
        approvalKey: await approvalKey(cookies, setPath(setId), revision),
      }),
    },
  });
const commit = (
  cookies: Cookies,
  draft: { setId: string; revision: number; token: string },
) =>
  app.inject({
    method: "POST",
    url: "/api/versions",
    headers: { origin },
    cookies,
    payload: { ...draft, description: "Waived commit", ticket: "NET-116" },
  });
async function current(cookies: Cookies) {
  await readyPreview(cookies);
  return (
    await app.inject({ url: "/api/change-sets/current/preview", cookies })
  ).json<{ setId: string; revision: number; token: string }>();
}
const assign = (
  admin: Cookies,
  principalId: string,
  scope: string,
  role: string,
) =>
  app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    headers: { origin },
    cookies: admin,
    payload: { scope, principalId, kind: "user", role },
  });
const waiverAudit = (setId: string) =>
  sql<{
    action: string;
    kind: string;
    actor: string;
    subject: string;
    reason: string;
    result: string;
    scopes: string[];
  }>`select action,kind,actor,subject,reason,result,scopes from audit_entry
    where "setId"=${setId}::uuid and action in ('waivePolicyFinding','withdrawPolicyWaiver') order by id`.execute(
    db,
  );

it("lets only an admin of an Affected Zone waive one deny finding on one resource of one Change set, with a reason", async () => {
  await addSecondZone("other", zone.settings.egressPosture, true);
  await policyServer();
  const instanceAdmin = await session(randomUUID());
  const zoneAdminId = randomUUID(),
    zoneAdmin = await session(zoneAdminId, false);
  const elsewhereId = randomUUID(),
    elsewhere = await session(elsewhereId, false);
  const editorId = randomUUID(),
    editor = await session(editorId, false);
  for (const [id, scope, role] of [
    [zoneAdminId, "zone:" + zone.id, "admin"],
    [elsewhereId, "zone:other", "admin"],
    [elsewhereId, "zone:" + zone.id, "editor"],
    [editorId, "zone:" + zone.id, "editor"],
  ] as const)
    expect((await assign(instanceAdmin, id, scope, role)).statusCode).toBe(204);

  const intraZone = { action: "allow" as const, destination: [zone.id] };
  const draft = await edit(zoneAdmin, "waived", "Waived", "create", intraZone);
  const affected = (
    await app.inject({
      url: "/api/change-sets/current/preview",
      cookies: zoneAdmin,
    })
  ).json<{ affectedZoneIds?: string[] }>();
  expect(affected.affectedZoneIds).toEqual([zone.id]);
  const nsg = deny("nsg-guard"),
    second = deny("second-guard");
  findings = [nsg, second];
  const before = await check(zoneAdmin, draft.setId, draft.revision);
  expect(before).toMatchObject({ blocked: true, canWaive: true });
  const [nsgKey, secondKey] = before.findings.map((f) => f.key);
  if (!nsgKey || !secondKey) throw new Error("Missing finding keys");
  expect(nsgKey).not.toBe(secondKey);
  expect(
    (await decide(zoneAdmin, draft.setId, draft.revision, "submit")).json(),
  ).toEqual({ reason: "policyDenied" });

  // A reason is mandatory, and the key must name a deny finding Azure reports now.
  for (const reason of [undefined, "", "   "])
    expect(
      (
        await grant(zoneAdmin, draft.setId, {
          revision: draft.revision,
          key: nsgKey,
          ...(reason !== undefined && { reason }),
        })
      ).statusCode,
    ).toBe(400);
  const unknown = await grant(zoneAdmin, draft.setId, {
    revision: draft.revision,
    key: "0".repeat(64),
    reason: "Not a finding",
  });
  expect(unknown.statusCode).toBe(409);
  expect(unknown.json()).toEqual({ reason: "findingChanged" });
  const stale = await grant(zoneAdmin, draft.setId, {
    revision: draft.revision + 1,
    key: nsgKey,
    reason: "Stale revision",
  });
  expect(stale.statusCode).toBe(409);

  // Admin elsewhere, editor and a non-participant may not waive this finding.
  const other = await edit(
    elsewhere,
    "elsewhere",
    "Elsewhere",
    "create",
    intraZone,
  );
  const otherCheck = await check(elsewhere, other.setId, other.revision);
  expect(otherCheck).toMatchObject({ blocked: true, canWaive: false });
  // A scoped reader who may not waive gets neither the details nor the keys.
  expect(otherCheck.findings).toEqual([
    { resourceId: zone.managedNsgId, effect: "Deny" },
    { resourceId: zone.managedNsgId, effect: "Deny" },
  ]);
  const refused = await grant(elsewhere, other.setId, {
    revision: other.revision,
    key: nsgKey,
    reason: "Admin in another Zone",
  });
  expect(refused.statusCode).toBe(403);
  expect(refused.json()).toEqual({ reason: "adminRequired" });
  const editorDraft = await edit(
    editor,
    "edited",
    "Edited",
    "create",
    intraZone,
  );
  expect(
    (
      await grant(editor, editorDraft.setId, {
        revision: editorDraft.revision,
        key: nsgKey,
        reason: "Editor",
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await grant(instanceAdmin, draft.setId, {
        revision: draft.revision,
        key: nsgKey,
        reason: "Not a participant",
      })
    ).statusCode,
  ).toBe(404);

  const granted = await grant(zoneAdmin, draft.setId, {
    revision: draft.revision,
    key: nsgKey,
    reason: "  False positive: the guardrail exempts this NSG  ",
  });
  expect(granted.statusCode, granted.body).toBe(201);
  expect(granted.json()).toMatchObject({
    key: nsgKey,
    resourceId: zone.managedNsgId,
    reason: "False positive: the guardrail exempts this NSG",
    grantedBy: "Editor " + zoneAdminId,
    finding: { assignmentId: nsg.assignmentId, effect: "Deny" },
  });
  expect(
    (
      await grant(zoneAdmin, draft.setId, {
        revision: draft.revision,
        key: nsgKey,
        reason: "Twice",
      })
    ).json(),
  ).toEqual({ reason: "waiverExists" });

  // The waiver covers its finding only: the second finding still blocks.
  const partial = await check(zoneAdmin, draft.setId, draft.revision);
  expect(partial.blocked).toBe(true);
  expect(partial.findings.find((f) => f.key === nsgKey)?.waiver).toMatchObject({
    reason: "False positive: the guardrail exempts this NSG",
  });
  expect(partial.findings.find((f) => f.key === secondKey)?.waiver).toBe(
    undefined,
  );
  expect(
    (await decide(zoneAdmin, draft.setId, draft.revision, "submit")).json(),
  ).toEqual({ reason: "policyDenied" });
  // The same finding on another resource is a different finding.
  findings = [nsg, deny("nsg-guard", zone.subnetId)];
  expect((await check(zoneAdmin, draft.setId, draft.revision)).blocked).toBe(
    true,
  );
  // The other Change set with the same finding stays blocked.
  findings = [nsg];
  expect((await check(elsewhere, other.setId, other.revision)).blocked).toBe(
    true,
  );
  expect(
    await waivedPolicyKeys(db, {
      stage: "commit",
      setId: other.setId,
      revision: other.revision,
      baseVersion: 0,
    }),
  ).toEqual(new Set());

  const waived = await check(zoneAdmin, draft.setId, draft.revision);
  expect(waived.blocked).toBe(false);
  const list = await app.inject({
    url: setPath(draft.setId) + "/precheck-waivers",
    cookies: zoneAdmin,
  });
  expect(list.statusCode).toBe(200);
  expect(list.headers["cache-control"]).toBe("no-store");
  expect(list.json()).toMatchObject([
    {
      key: nsgKey,
      resourceId: zone.managedNsgId,
      grantedBy: "Editor " + zoneAdminId,
      finding: { resourceId: zone.managedNsgId, effect: "Deny" },
    },
  ]);
  expect(list.json<[{ finding: object }]>()[0].finding).not.toHaveProperty(
    "assignmentId",
  );
  expect(
    (
      await app.inject({
        url: setPath(draft.setId) + "/precheck-waivers",
        cookies: editor,
      })
    ).statusCode,
  ).toBe(404);

  // Withdrawing blocks again; granting again lets it through.
  expect((await withdraw(editor, draft.setId, nsgKey)).statusCode).toBe(403);
  expect((await withdraw(zoneAdmin, draft.setId, nsgKey)).statusCode).toBe(204);
  expect((await withdraw(zoneAdmin, draft.setId, nsgKey)).statusCode).toBe(404);
  expect((await check(zoneAdmin, draft.setId, draft.revision)).blocked).toBe(
    true,
  );
  expect(
    (
      await grant(zoneAdmin, draft.setId, {
        revision: draft.revision,
        key: nsgKey,
        reason: "Policy owner confirmed the exemption",
      })
    ).statusCode,
  ).toBe(201);
  const selection = (
    await app.inject({ url: "/api/change-sets", cookies: zoneAdmin })
  ).json<{ token: string }>();
  expect(
    (
      await app.inject({
        method: "PUT",
        url: setPath(draft.setId) + "/details",
        headers: { origin },
        cookies: zoneAdmin,
        payload: {
          token: selection.token,
          description: "Waived Review",
          ticket: "",
        },
      })
    ).statusCode,
  ).toBe(204);
  const submitted = await decide(
    zoneAdmin,
    draft.setId,
    draft.revision,
    "submit",
  );
  expect(submitted.statusCode, submitted.body).toBe(204);

  // Approvers see the waiver in the Review.
  const reviews = await app.inject({
    url: "/api/change-sets/reviews",
    cookies: instanceAdmin,
  });
  const entry = reviews
    .json<
      {
        id: string;
        policy?: { findings: CheckedFinding[] };
        waivers?: { key: string; reason: string; grantedBy: string }[];
      }[]
    >()
    .find((e) => e.id === draft.setId);
  expect(entry?.waivers).toMatchObject([
    {
      key: nsgKey,
      reason: "Policy owner confirmed the exemption",
      grantedBy: "Editor " + zoneAdminId,
    },
  ]);
  expect(entry?.policy?.findings).toMatchObject([
    {
      assignmentId: nsg.assignmentId,
      waiver: { reason: "Policy owner confirmed the exemption" },
    },
  ]);

  const audit = (await waiverAudit(draft.setId)).rows;
  expect(audit.map((e) => [e.action, e.kind, e.reason])).toEqual([
    [
      "waivePolicyFinding",
      "changeSets",
      "False positive: the guardrail exempts this NSG",
    ],
    ["withdrawPolicyWaiver", "changeSets", "Withdrew the Pre-check waiver"],
    [
      "waivePolicyFinding",
      "changeSets",
      "Policy owner confirmed the exemption",
    ],
  ]);
  for (const e of audit) {
    expect(e.actor).toBe("Editor " + zoneAdminId);
    expect(e.subject).toBe(draft.setId + " · " + zone.managedNsgId);
    expect(e.scopes).toContain("zone:" + zone.id);
    expect(JSON.parse(e.result)).toEqual({
      key: nsgKey,
      assignmentId: nsg.assignmentId,
      effect: "Deny",
    });
  }
  expect((await waiverAudit(other.setId)).rows).toEqual([]);
}, 60000);

it("keeps a waiver across a Rebase while the finding stays the same and lets both pre-check stages send the write", async () => {
  await policyServer();
  const ownerId = randomUUID(),
    owner = await session(ownerId);
  const committer = await session(randomUUID());
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/instance/approval",
        headers: { origin },
        cookies: owner,
        payload: { level: "none" },
      })
    ).statusCode,
  ).toBe(204);
  const draft = await edit(owner, "waived", "Waived", "create");
  const finding = deny("rebase-guard");
  findings = [finding];
  const [first] = (await check(owner, draft.setId, draft.revision)).findings;
  if (!first) throw new Error("Missing finding");
  expect(
    (
      await grant(owner, draft.setId, {
        revision: draft.revision,
        key: first.key,
        reason: "Exempted by the platform team",
      })
    ).statusCode,
  ).toBe(201);

  // Another Commit rebases the waived Change set.
  findings = [];
  const independent = await edit(committer, "independent", "Other", "create");
  const published = await commit(committer, independent);
  expect(published.statusCode, published.body).toBe(201);
  const rebased = await current(owner);
  expect(rebased.setId).toBe(draft.setId);
  expect(rebased.revision).toBeGreaterThan(draft.revision);

  findings = [finding];
  const after = await check(owner, rebased.setId, rebased.revision);
  expect(after.blocked).toBe(false);
  expect(after.findings).toMatchObject([
    { key: first.key, waiver: { reason: "Exempted by the platform team" } },
  ]);

  // Stage 1 lapses with a changed finding and passes with the waived one.
  findings = [{ ...finding, reason: "A changed restriction" }];
  const changed = await check(owner, rebased.setId, rebased.revision);
  expect(changed.blocked).toBe(true);
  expect(changed.findings[0]?.waiver).toBeUndefined();
  const refused = await commit(owner, rebased);
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toEqual({
    reason: "precheckFailed",
    detail: "Azure Policy denies a planned write.",
  });
  findings = [finding];
  planned.mockClear();
  const committed = await commit(owner, rebased);
  expect(committed.statusCode, committed.body).toBe(201);
  expect(planned).toHaveBeenCalledOnce();
  const { number } = committed.json<{ number: number }>();
  expect((await withdraw(owner, draft.setId, first.key)).json()).toEqual({
    reason: "committed",
  });

  // Stage 2 lets the waived write through; Azure denies it as a permanent error.
  const sent: string[] = [];
  const write = vi.fn((step: ArmWrite) => {
    sent.push(step.resource_id);
    return Promise.resolve({
      status: "failed" as const,
      reason: "ARM HTTP 403 RequestDisallowedByPolicy · Denied by Azure",
    });
  });
  const stage2 = vi.fn(gate);
  await runArmDeployment(
    db,
    tenantId,
    envId,
    write,
    () => Promise.resolve({ status: "confirmed" }),
    stage2,
  );
  expect(stage2).toHaveBeenCalledOnce();
  expect(stage2.mock.calls[0]?.[1]).toEqual({
    stage: "deployment",
    version: number,
    environmentId: envId,
  });
  expect(sent).toContain(zone.managedNsgId);
  const job = await sql<{
    status: string;
    error: string | null;
  }>`select status,error from arm_deployment where environment_id=${envId} and version=${number}`.execute(
    db,
  );
  expect(job.rows[0]?.status).toBe("failed");
  expect(job.rows[0]?.error).not.toBe("Azure Policy denies a planned write.");
  const writes = await sql<{
    status: string;
    error: string | null;
  }>`select status,error from arm_resource_write where environment_id=${envId} and version=${number} and resource_id=${zone.managedNsgId}`.execute(
    db,
  );
  expect(writes.rows).toEqual([
    {
      status: "failed",
      error: "ARM HTTP 403 RequestDisallowedByPolicy · Denied by Azure",
    },
  ]);

  // A REST Retry runs stage 2 again, and the waiver still lets the write through.
  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/" + String(number) + "/retry",
    headers: { origin },
    cookies: owner,
  });
  expect(retry.statusCode, retry.body).toBe(202);
  await runArmDeployment(
    db,
    tenantId,
    envId,
    write,
    () => Promise.resolve({ status: "confirmed" }),
    stage2,
  );
  expect(stage2).toHaveBeenCalledTimes(2);
  expect(sent.filter((id) => id === zone.managedNsgId)).toHaveLength(2);

  // Without the waiver for this Version, stage 2 stops before the first write.
  findings = [{ ...finding, assignmentId: "changed" }];
  expect(
    await gate([], {
      stage: "deployment",
      version: number,
      environmentId: envId,
    }),
  ).toBe("Azure Policy denies a planned write.");
}, 60000);

it("lists waived findings in the Emergency Commit dialog and asks only for the others", async () => {
  await policyServer();
  const owner = await session(randomUUID());
  const draft = await edit(owner, "emergency", "Emergency", "create");
  const waivedFinding = deny("emergency-waived"),
    open = deny("emergency-open");
  findings = [waivedFinding, open];
  const [waived, blocking] = (await check(owner, draft.setId, draft.revision))
    .findings;
  if (!waived || !blocking) throw new Error("Missing findings");
  expect(
    (
      await grant(owner, draft.setId, {
        revision: draft.revision,
        key: waived.key,
        reason: "Granted in Review",
      })
    ).statusCode,
  ).toBe(201);
  const dialog = await app.inject({
    method: "POST",
    url:
      setPath(draft.setId) +
      "/previews/" +
      String(draft.revision) +
      "/emergency",
    headers: { origin },
    cookies: owner,
  });
  expect(dialog.statusCode, dialog.body).toBe(200);
  const body = dialog.json<{
    reviewKey: string;
    blockingKeys: string[];
    findings: CheckedFinding[];
  }>();
  expect(body.blockingKeys).toEqual([blocking.key]);
  expect(body.findings).toMatchObject([
    { key: waived.key, waiver: { reason: "Granted in Review" } },
    { key: blocking.key },
  ]);
  expect(body.findings[1]?.waiver).toBeUndefined();
  const emergency = (waivers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: "/api/versions/emergency",
      headers: { origin },
      cookies: owner,
      payload: {
        ...draft,
        description: "Emergency with a waiver",
        emergency: { reason: "Outage", reviewKey: body.reviewKey, waivers },
      },
    });
  expect(
    (
      await emergency({
        [waived.key]: "Twice",
        [blocking.key]: "Emergency waiver",
      })
    ).statusCode,
  ).toBe(409);
  const published = await emergency({ [blocking.key]: "Emergency waiver" });
  expect(published.statusCode, published.body).toBe(201);
  const { number } = published.json<{ number: number }>();
  expect(
    await waivedPolicyKeys(db, {
      stage: "deployment",
      version: number,
      environmentId: envId,
    }),
  ).toEqual(new Set([waived.key, blocking.key]));
}, 60000);

it("lets the restricted API and worker roles grant, read and withdraw waivers but not change them", async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const api = "api_" + suffix,
    worker = "runtime_" + suffix;
  await sql.raw(await splitRoleGrants(api, worker)).execute(db);
  await sql
    .raw("grant usage on schema " + schema + " to " + api + "," + worker)
    .execute(db);
  const draft = await edit(
    await session(randomUUID()),
    "grants",
    "Grants",
    "create",
  );
  const key = "a".repeat(64);
  for (const role of [api, worker]) {
    const url = new URL(address.href);
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + role,
    );
    const connection = openDatabase(url.href);
    try {
      await sql`insert into precheck_waiver(set_id,finding_key,resource_id,finding,reason,granted_by,granted_by_name)
        values(${draft.setId},${key},${zone.managedNsgId},'{}'::jsonb,'Role check','admin','Admin')`.execute(
        connection,
      );
      expect(
        await waivedPolicyKeys(connection, {
          stage: "commit",
          setId: draft.setId,
          revision: draft.revision,
          baseVersion: 0,
        }),
      ).toEqual(new Set([key]));
      expect(
        await waivedPolicyKeys(connection, {
          stage: "deployment",
          version: 1,
          environmentId: envId,
        }),
      ).toEqual(new Set());
      await expect(
        sql`update precheck_waiver set reason='Changed'`.execute(connection),
      ).rejects.toThrow(/permission denied/);
      await sql`delete from precheck_waiver where set_id=${draft.setId}`.execute(
        connection,
      );
    } finally {
      await connection.destroy();
    }
  }
}, 60000);
