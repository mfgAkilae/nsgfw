import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { saveNetworkRead, type CommitRequest } from "@nsgfw/db";
import type { HandoverReview, ReadWriterEvidence } from "@nsgfw/model";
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
  zone,
  origin,
  session,
  readyPreview,
  restartServer,
  post,
  type Cookies,
} from "./publication-fixture.js";

it("binds foreign ownership and incomplete evidence to an authorized Author, rechecks both, and audits the exact confirmation", async () => {
  const admin = await session("writer-admin");
  const authorId = randomUUID(),
    approverId = randomUUID();
  const author = await session(authorId, false);
  const approver = await session(approverId, false);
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
  const readWriterEvidence: ReadWriterEvidence = async (target) => {
    reads++;
    expect(target.nsgId).toBe(foreign.id.toLowerCase());
    expect(target.ownNsg).toBe(false);
    return (await writerFixture(observation)(target)).map((source) =>
      source.source === "markers" ? { ...source, status: "unknown" } : source,
    );
  };
  let plannedOwner: string | undefined;
  await restartServer("app", {
    readWriterEvidence,
    commitPrecheck(resources) {
      const write = resources.find(
        (entry) => entry.resourceId.toLowerCase() === foreign.id.toLowerCase(),
      );
      if (write?.target?.kind === "nsg")
        plannedOwner = write.target.tags["nsgfw-managed-by"];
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
  const target = { environmentId: envId, subnetId: vnetId + "/subnets/adopt" };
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
  await readyPreview(author);
  const { setId, revision } = (
    await request(author, "/api/change-sets/current/preview")
  ).json<CommitRequest>();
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
  const decide = (
    who: Cookies,
    decision: "submit" | "approve",
    handoverKey?: string,
  ) =>
    request(who, "/api/change-sets/" + setId + "/decision", "POST", {
      revision,
      decision,
      ...(handoverKey && { handoverKey }),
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
  const second = (await review(author)).json<HandoverReview>();
  expect(second.key).not.toBe(first.key);
  expect((await decide(author, "submit", second.key)).statusCode).toBe(204);
  const bound = (await review(approver)).json<HandoverReview>().confirmation;
  expect(bound).toMatchObject({
    actorId: authorId,
    actor: "Editor " + authorId,
    revision,
    evidence: second.evidence,
  });
  expect(bound?.at).toBeTruthy();
  expect((await grant(approverId, "viewer")).statusCode).toBe(204);
  const authorizedReads = reads;
  expect((await review(approver)).statusCode).toBe(404);
  expect((await decide(approver, "approve")).statusCode).toBe(403);
  expect(reads).toBe(authorizedReads);
  expect((await grant(approverId, "approver")).statusCode).toBe(204);
  expect((await decide(approver, "approve")).statusCode).toBe(204);
  const commit = async () => {
    const current = await request(author, "/api/change-sets/current/preview");
    return post(app, author, {
      setId,
      revision,
      token: current.json<CommitRequest>().token,
      description,
    });
  };
  expect((await grant(authorId, "viewer")).statusCode).toBe(204);
  expect((await commit()).statusCode).toBe(403);
  expect((await grant(authorId, "editor")).statusCode).toBe(204);
  observation++;
  expect((await commit()).json()).toEqual({ reason: "writerHandoverChanged" });
  const stale = (await review(author)).json<HandoverReview>();
  expect(stale.stale).toBe(true);
  expect(stale.confirmation?.evidence).toEqual(second.evidence);
  expect((await decide(author, "submit", stale.key)).statusCode).toBe(204);
  expect((await commit()).statusCode).toBe(403); // Prior approval was for the earlier evidence.
  expect((await decide(approver, "approve")).statusCode).toBe(204);
  expect((await commit()).statusCode).toBe(201);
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
  expect(audit).toMatchObject({ revision, evidence: stale.evidence[0] });
  expect(
    Date.parse((audit as { confirmedAt: string }).confirmedAt),
  ).toBeGreaterThan(Date.parse(bound?.at ?? ""));
}, 30000);
