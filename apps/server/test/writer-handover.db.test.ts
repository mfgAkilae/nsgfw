import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { saveNetworkRead, type CommitRequest } from "@nsgfw/db";
import type { HandoverReview, ReadWriterEvidence } from "@nsgfw/model";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import {
  importFixture,
  vnetId,
  writerFixture,
} from "../../../e2e/onboarding-fixture.js";
import {
  app,
  db,
  envId,
  edit,
  tenantId,
  options,
  zone,
  origin,
  session,
  readyPreview,
  restartServer,
  post,
  approvalKey,
  type Cookies,
} from "./publication-fixture.js";

const scenarios = ["original", "same evidence", "changed evidence"] as const;

it.each(scenarios)(
  "binds verified writer handover to the reviewed Change set (%s)",
  checkHandover,
  30000,
);

async function checkHandover(scenario: (typeof scenarios)[number]) {
  const admin = await session("writer-admin");
  const authorId = randomUUID(),
    approverId = randomUUID();
  const author = await session(authorId, false);
  let approver = await session(approverId, false);
  const instance = randomUUID();
  const observed = importFixture();
  const [foreign, shared] = observed.nsgs ?? [];
  if (!foreign || !shared) throw new Error("Missing import targets");
  foreign.recoveryMarkers = {
    "nsgfw-managed-by": instance,
    "nsgfw-version": "27",
    "nsgfw-zone": "previous",
  };
  observed.nsgs = [shared];
  observed.managedNsgs = [{ owner: instance, snapshot: foreign }];
  await db
    .insertInto("environment_member")
    .values({
      environment_id: envId,
      resource: vnetId.split("/").slice(0, 3).join("/"),
    })
    .execute();
  await saveNetworkRead(db, envId, 1, observed);
  let observation = 1,
    reads = 0;
  let completeMarkers = false;
  let markerPresent = true;
  let holdRead = false;
  const sessionHash = (who: Cookies) =>
    createHash("sha256")
      .update(who["__Host-nsgfw-session"])
      .digest("base64url");
  const readWriterEvidence: ReadWriterEvidence = async (target) => {
    reads++;
    expect(target.nsgId).toBe(foreign.id.toLowerCase());
    expect(target.ownNsg).toBe(false);
    if (holdRead) await delay(2300);
    return (await writerFixture(observation)(target)).map((source) =>
      source.source === "markers"
        ? {
            source: "markers",
            status: completeMarkers ? "complete" : "unknown",
            findings:
              completeMarkers && markerPresent
                ? Object.entries(foreign.recoveryMarkers ?? {}).map(
                    ([operation, value]) => ({
                      resourceId: foreign.id.toLowerCase(),
                      operation,
                      value,
                    }),
                  )
                : [],
          }
        : source,
    );
  };
  let plannedOwner: string | undefined;
  await restartServer("app", {
    readWriterEvidence,
    identityProvider: {
      ...options.identityProvider,
      authorizationUrl: () => Promise.resolve("https://identity.example.test"),
      redeem: () =>
        Promise.resolve({
          tenantId,
          objectId: approverId,
          displayName: "Editor " + approverId,
          authTime: Math.floor(Date.now() / 1000),
          roles: [],
        }),
    },
    commitPrecheck(resources) {
      const write = resources.find(
        (entry) => entry.resourceId.toLowerCase() === foreign.id.toLowerCase(),
      );
      const owner =
        write?.target?.kind === "nsg" && write.target.tags["nsgfw-managed-by"];
      if (typeof owner === "string") plannedOwner = owner;
      return Promise.resolve(null);
    },
  });
  const request = (
    cookies: Cookies,
    url: string,
    method: "GET" | "POST" | "PUT" = "GET",
    payload?: object,
  ) =>
    app.inject({
      cookies,
      url,
      method,
      headers: { origin },
      ...(payload && { payload }),
    });
  const grant = (principalId: string, role: string, scope = "vnet:" + vnetId) =>
    request(admin, "/api/access/assignments", "PUT", {
      scope,
      role,
      principalId,
      kind: "user",
    });
  expect((await grant(authorId, "editor")).statusCode).toBe(204);
  expect((await grant(authorId, "editor", "zone:" + zone.id)).statusCode).toBe(
    204,
  );
  expect((await grant(approverId, "approver")).statusCode).toBe(204);
  expect(
    (await grant(approverId, "approver", "zone:" + zone.id)).statusCode,
  ).toBe(204);
  expect(
    (
      await request(admin, "/api/instance/approval", "PUT", {
        level: "four-eyes",
      })
    ).statusCode,
  ).toBe(204);
  const target = {
    environmentId: envId,
    subnetId: vnetId + "/subnets/adopt",
  };
  const proposal = await request(
    author,
    "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
  );
  expect(proposal.statusCode).toBe(200);
  const proposed = proposal.json<ZoneProposal>();
  expect(proposed.existing?.disposition).toBe("adopt");
  expect(
    proposed.writerSources?.map(({ source, status }) => [source, status]),
  ).toEqual([
    ["markers", "unknown"],
    ["resourceChanges", "unknown"],
    ["activityLog", "complete"],
  ]);
  expect(reads).toBe(1);
  const { proposalKey, token } = proposed;
  expect(
    (
      await request(author, "/api/zones/onboarding", "POST", {
        ...target,
        proposalKey,
        token,
        name: "Adopted legacy",
        includeDns: false,
        egressPosture: "strict",
      })
    ).statusCode,
  ).toBe(200);
  expect(reads).toBe(2);
  if (scenario === "same evidence")
    await edit(author, "unrelated", "Unrelated disabled Rule", "create", {
      enabled: false,
      source: [zone.id],
      destination: [zone.id],
    });
  await readyPreview(author);
  const initial = (
    await request(author, "/api/change-sets/current/preview")
  ).json<CommitRequest>();
  const { setId } = initial;
  let { revision } = initial;
  const description = "Adopt existing NSG";
  const list = (await request(author, "/api/change-sets")).json<{
    token: string;
  }>();
  expect(
    (
      await request(author, "/api/change-sets/" + setId + "/details", "PUT", {
        token: list.token,
        description,
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  const review = (who: Cookies) =>
    request(
      who,
      `/api/change-sets/${setId}/previews/${String(revision)}/handover`,
    );
  const decide = async (
    who: Cookies,
    decision: "submit" | "approve",
    handoverKey?: string,
    handoverConfirmationId?: string,
  ) =>
    request(who, "/api/change-sets/" + setId + "/decision", "POST", {
      revision,
      decision,
      ...(decision === "approve" && {
        approvalKey: await approvalKey(
          who,
          "/api/change-sets/" + setId,
          revision,
        ),
      }),
      ...(handoverKey && { handoverKey }),
      ...(handoverConfirmationId && { handoverConfirmationId }),
    });
  const first = (await review(author)).json<HandoverReview>();
  expect(first.evidence[0]?.checks).toEqual([
    "armSubnet",
    "otherInstance",
    "unknown",
  ]);
  expect(first.evidence[0]?.sources[0]?.findings).toContainEqual({
    resourceId: foreign.id.toLowerCase(),
    operation: "nsgfw-managed-by",
    value: instance,
  });
  expect((await review(approver)).statusCode).toBe(404);
  expect((await decide(author, "submit")).statusCode).toBe(409);
  expect((await grant(authorId, "viewer")).statusCode).toBe(204);
  expect((await review(author)).json<HandoverReview>()).toMatchObject({
    canConfirm: false,
  });
  expect((await decide(author, "submit", first.key)).statusCode).toBe(403);
  expect((await grant(authorId, "editor")).statusCode).toBe(204);
  observation++;
  expect((await decide(author, "submit", first.key)).json()).toEqual({
    reason: "writerHandoverChanged",
  });
  completeMarkers = true;
  const second = (await review(author)).json<HandoverReview>();
  expect(second.key).not.toBe(first.key);
  await sql`update auth_session set expires_at=clock_timestamp()+interval '2 seconds'
  where session_hash=${sessionHash(author)}`.execute(db);
  const readsBeforeExpiry = reads;
  holdRead = true;
  expect((await decide(author, "submit", second.key)).statusCode).toBe(403);
  holdRead = false;
  expect(reads).toBe(readsBeforeExpiry + 1);
  expect(
    (
      await sql`select from change_set_submission where set_id=${setId}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
  await sql`update auth_session set expires_at=clock_timestamp()+interval '1 hour'
  where session_hash=${sessionHash(author)}`.execute(db);
  expect((await decide(author, "submit", second.key)).statusCode).toBe(204);
  if (scenario === "original") {
    const group = randomUUID();
    const scoped = randomUUID();
    expect((await grant(scoped, "viewer")).statusCode).toBe(204);
    expect(
      (
        await request(admin, "/api/access/assignments", "PUT", {
          scope: "vnet:" + vnetId,
          role: "approver",
          principalId: group,
          kind: "group",
        })
      ).statusCode,
    ).toBe(204);
    const existing = await session(scoped, false, []);
    expect((await review(existing)).statusCode).toBe(404);
    await session(scoped, false, [group]);
    const granted = await review(existing);
    expect(granted.statusCode, granted.body).toBe(200);
    expect(granted.json<HandoverReview>().evidence).toEqual(second.evidence);
    await session(scoped, false, []);
    expect((await review(existing)).statusCode).toBe(404);
  }
  const bound = (await review(approver)).json<HandoverReview>().confirmation;
  expect(bound).toMatchObject({
    actorId: authorId,
    actor: "Editor " + authorId,
    revision,
    evidence: second.evidence,
  });
  if (!bound?.id) throw new Error("Missing bound handover ID");
  if (scenario !== "same evidence") {
    expect((await grant(approverId, "viewer")).statusCode).toBe(204);
    const authorizedReads = reads;
    expect((await review(approver)).statusCode).toBe(404);
    expect((await decide(approver, "approve")).statusCode).toBe(403);
    expect(reads).toBe(authorizedReads);
    expect((await grant(approverId, "approver")).statusCode).toBe(204);
  }
  expect((await decide(approver, "approve")).statusCode).toBe(409);
  expect(
    (await decide(approver, "approve", undefined, bound.id)).statusCode,
  ).toBe(204);
  if (scenario !== "original") {
    if (scenario === "changed evidence") markerPresent = false;
    const workspace = (
      await request(author, "/api/rule-base")
    ).json<RuleWorkspace>();
    const layout = await request(author, "/api/folders/actions", "POST", {
      token: workspace.token,
      action: "create",
      name: "Imported applications",
    });
    expect(layout.statusCode, layout.body).toBe(200);
    const after = layout.json<RuleWorkspace>();
    if (!after.changeSet) throw new Error("Missing Folder Change set");
    revision = after.changeSet.revision;
    await readyPreview(author);
    const inspected = (await review(author)).json<HandoverReview>();
    const publish = (id: string) =>
      post(app, author, {
        setId,
        revision,
        token: after.token,
        description,
        handoverConfirmationId: id,
      });
    if (scenario === "same evidence") {
      const approvals = await sql<{
        scope: string;
        artifact: { handoverConfirmationId?: string };
      }>`select scope,artifact from change_set_approval
        where set_id=${setId} and invalidated_at is null`.execute(db);
      expect(
        approvals.rows.find((row) => row.scope === "zone:" + zone.id)?.artifact,
      ).toBeDefined();
      expect(
        approvals.rows.find((row) => row.scope === "zone:" + zone.id)?.artifact,
      ).not.toHaveProperty("handoverConfirmationId");
      for (const { zoneId } of bound.evidence)
        expect(
          approvals.rows.find((row) => row.scope === "zone:" + zoneId)?.artifact
            .handoverConfirmationId,
        ).toBe(bound.id);
      expect(inspected.confirmation).toEqual({
        ...bound,
        revision,
        key: inspected.key,
      });
      expect(inspected.key).not.toBe(second.key);
      const committed = await publish(bound.id);
      expect(committed.statusCode, committed.body).toBe(201);
      return;
    }
    expect(inspected.confirmation).toBeUndefined();
    expect((await publish(bound.id)).statusCode).toBe(403);
    expect((await decide(author, "submit", inspected.key)).statusCode).toBe(
      204,
    );
    const renewed = (await review(author)).json<HandoverReview>().confirmation;
    if (!renewed) throw new Error("Missing new review");
    expect(renewed.id).not.toBe(bound.id);
    expect((await publish(renewed.id)).statusCode).toBe(403);
    expect(
      (await decide(approver, "approve", undefined, renewed.id)).statusCode,
    ).toBe(204);
    const committed = await publish(renewed.id);
    expect(committed.statusCode, committed.body).toBe(201);
    return;
  }
  const current = await request(author, "/api/change-sets/current/preview");
  const commitRequest = {
    setId,
    revision,
    token: current.json<CommitRequest>().token,
    description,
  };
  const commit = (handoverConfirmationId: string) =>
    post(app, author, { ...commitRequest, handoverConfirmationId });
  expect((await grant(authorId, "viewer")).statusCode).toBe(204);
  expect((await commit(bound.id)).statusCode).toBe(403);
  expect((await grant(authorId, "editor")).statusCode).toBe(204);
  await sql`update auth_session set auth_time=null where session_hash=${sessionHash(approver)}`.execute(
    db,
  );
  const challenge = await app.inject({
    method: "POST",
    url: "/api/change-sets/" + setId + "/decision",
    cookies: approver,
    headers: { origin, prefer: "interactive" },
    payload: {
      revision,
      decision: "approve",
      approvalKey: await approvalKey(
        approver,
        "/api/change-sets/" + setId,
        revision,
      ),
      handoverConfirmationId: bound.id,
    },
  });
  expect(challenge.statusCode).toBe(428);
  markerPresent = false;
  expect((await commit(bound.id)).json()).toEqual({
    reason: "writerHandoverChanged",
  });
  const stale = (await review(author)).json<HandoverReview>();
  expect(stale.stale).toBe(true);
  expect(stale.evidence[0]?.sources[0]).toEqual({
    source: "markers",
    status: "complete",
    findings: [],
  });
  expect(stale.confirmation?.evidence).toEqual(second.evidence);
  expect((await decide(author, "submit", stale.key)).statusCode).toBe(204);
  const next = (await review(author)).json<HandoverReview>().confirmation;
  if (!next?.id) throw new Error("Missing renewed handover ID");
  expect(next.revision).toBe(bound.revision);
  expect(next.id).not.toBe(bound.id);
  expect((await commit(next.id)).statusCode).toBe(403); // The earlier approval was invalidated.
  const { state } = challenge.json<{ state: string }>();
  const binding = challenge.cookies[0];
  if (!binding) throw new Error("Missing step-up cookie");
  const callback = await app.inject({
    url: "/auth/callback?code=test-code&state=" + state,
    cookies: { ...approver, [binding.name]: binding.value },
  });
  expect(callback.headers.location).toMatch(/\/failed$/);
  const rotated = callback.cookies.find(
    (cookie) => cookie.name === "__Host-nsgfw-session",
  );
  if (!rotated) throw new Error("Missing rotated approval session");
  approver = { "__Host-nsgfw-session": rotated.value };
  expect(
    (await decide(approver, "approve", undefined, bound.id)).statusCode,
  ).toBe(409);
  expect(
    (await decide(approver, "approve", undefined, next.id)).statusCode,
  ).toBe(204);
  expect((await commit(bound.id)).json()).toEqual({
    reason: "writerHandoverChanged",
  });
  expect((await commit(next.id)).statusCode).toBe(201);
  expect((await commit(bound.id)).json()).toEqual({
    reason: "alreadyCommitted",
  });
  expect((await commit(next.id)).statusCode).toBe(200);
  const currentInstance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  expect(plannedOwner).toBe(currentInstance.id);
  const baseline = (
    await sql<{ owner: string }>`
  select value#>>'{importBaseline,recoveryMarkers,nsgfw-managed-by}' as owner
  from deployed_state where lower(resource_id)=${foreign.id.toLowerCase()}
`.execute(db)
  ).rows[0];
  expect(baseline?.owner).toBe(instance);
  const { rows } = await sql<{
    actorId: string;
    timestamp: Date;
    reason: string;
  }>`
  select "actorId",timestamp,reason from audit_entry where action='confirmWriterHandover' order by id
`.execute(db);
  expect(rows).toHaveLength(2);
  expect(rows[1]?.actorId).toBe(authorId);
  expect(rows[1]?.timestamp instanceof Date).toBe(true);
  const audit: unknown = JSON.parse(rows[1]?.reason ?? "{}");
  expect(audit).toMatchObject({
    revision,
    confirmationId: next.id,
    evidence: stale.evidence[0],
  });
  expect(
    Date.parse((audit as { confirmedAt: string }).confirmedAt),
  ).toBeGreaterThan(Date.parse(bound.at));
}
