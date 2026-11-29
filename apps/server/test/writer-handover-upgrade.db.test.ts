import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  databaseUrlForWorker,
  migrate,
  openDatabase,
  saveNetworkRead,
  verifyAuditIfDue,
  type CommitRequest,
} from "@nsgfw/db";
import { anyAddress, anyService } from "@nsgfw/model";
import type { HandoverReview } from "@nsgfw/model";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import {
  onboardingFixture,
  vnetId,
  writerFixture,
} from "../../../e2e/onboarding-fixture.js";
import {
  app,
  attemptIncompleteOnboarding,
  db,
  envId,
  options,
  origin,
  post,
  previous032Module,
  restartServer,
  schema,
  session,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

it.runIf(!!process.env.NSGFW_032_ROOT)(
  "fences a compiled 032 publisher and approver across 033 while preserving unaffected approvals and receipts",
  { meta: { from032: true }, timeout: 60000 },
  async () => {
    const oldApi = (await import(
      previous032Module("apps/server/dist/http.js")
    )) as typeof import("../src/http.js");
    const oldDb = (await import(
      previous032Module("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");

    const suffix = randomBytes(8).toString("hex");
    const apiRole = "writer_api_" + suffix;
    const workerRole = "writer_worker_" + suffix;
    const password = randomBytes(18).toString("hex");
    const driver = await readFile(
      new URL(previous032Module("scripts/test-image-roles.sql")),
      "utf8",
    );
    // The hosting release of 032 moved the grants into psql includes.
    // Resolve them with that checkout's fixture helper against its own schema.
    const legacyGrants = driver.includes("\\ir grant-serving-roles.sql")
      ? await (
          (await import(
            previous032Module("scripts/split-role-grants.ts")
          )) as typeof import("../../../scripts/split-role-grants.ts")
        ).splitRoleGrants(apiRole, workerRole)
      : driver
          .replaceAll("nsgfw_runtime", workerRole)
          .replaceAll("nsgfw_api", apiRole);
    await sql
      .raw(
        legacyGrants.replaceAll(
          " login;",
          " login password '" + password + "';",
        ),
      )
      .execute(db);
    const serving = sql.join([sql.id(apiRole), sql.id(workerRole)]);
    await sql`grant usage on schema ${sql.id(schema)} to ${serving}`.execute(
      db,
    );
    await sql`grant select, insert on audit_entry to ${serving};
      grant select, update(delivered) on audit_stdout to ${serving};
      grant select,update(refresh_until),insert(tenant_id,object_id,refresh_until),update(groups,checked_at) on bearer_membership to ${serving}`.execute(
      db,
    );
    const login = (role: string) => {
      const url = new URL(databaseUrlForWorker(db));
      url.username = role;
      url.password = password;
      return url.href;
    };
    const previous = oldDb.openDatabase(login(apiRole));
    const current = openDatabase(login(workerRole));
    const old = await oldApi.buildAppServer(
      fileURLToPath(new URL("../../web/dist/", import.meta.url)),
      {
        ...options,
        db: previous,
      },
    );
    const authorId = "writer-upgrade-author";
    const approverId = "writer-upgrade-approver";
    try {
      await old.ready();
      await db
        .updateTable("environment")
        .set({
          resource_group_pattern: "{vnetResourceGroup}",
          nsg_pattern: "nsg-{subnet}",
        })
        .where("id", "=", envId)
        .execute();
      await db
        .insertInto("environment_member")
        .values({
          environment_id: envId,
          resource: vnetId.split("/").slice(0, 3).join("/"),
        })
        .execute();
      await saveNetworkRead(db, envId, 1, onboardingFixture());
      const reviewer = await session(approverId);
      const author = await session(authorId);
      const historic = await session("writer-upgrade-history");
      const request = (
        server: typeof app,
        who: Cookies,
        url: string,
        method: "GET" | "POST" | "PUT" = "GET",
        payload?: object,
      ) =>
        server.inject({
          url,
          method,
          cookies: who,
          headers: { origin },
          ...(payload && { payload }),
        });
      const rule = async (who: Cookies, id: string, enabled = true) => {
        const workspace = (
          await request(old, who, "/api/rule-base")
        ).json<RuleWorkspace>();
        const response = await request(old, who, "/api/rules/" + id, "PUT", {
          verb: "create",
          token: workspace.token,
          rule: {
            id,
            name: id,
            action: "allow",
            source: [zone.id],
            destination: [anyAddress.id],
            service: [anyService.id],
            owner: { kind: "group", id: "test" },
            enabled,
            ticketReference: "",
            comment: "",
          },
        });
        expect(response.statusCode, response.body).toBe(200);
      };
      const ready = async (
        server: typeof app,
        who: Cookies,
        description: string,
      ) => {
        const address = "/api/change-sets/current/preview";
        await expect
          .poll(
            async () =>
              (await request(server, who, address)).json<{
                summary?: { status: string };
              }>().summary?.status,
            { timeout: 15000 },
          )
          .toBe("ready");
        const { setId, revision, token } = (
          await request(server, who, address)
        ).json<CommitRequest>();
        return { setId, revision, token, description };
      };
      const decide = (
        server: typeof app,
        who: Cookies,
        draft: CommitRequest,
        decision: "submit" | "approve",
        extra = {},
      ) =>
        request(
          server,
          who,
          "/api/change-sets/" + draft.setId + "/decision",
          "POST",
          { decision, revision: draft.revision, ...extra },
        );
      const describe = async (who: Cookies, draft: CommitRequest) => {
        const { token } = (await request(old, who, "/api/change-sets")).json<{
          token: string;
        }>();
        expect(
          (
            await request(
              old,
              who,
              "/api/change-sets/" + draft.setId + "/details",
              "PUT",
              {
                token,
                description: draft.description,
                ticket: "",
              },
            )
          ).statusCode,
        ).toBe(204);
        return ready(old, who, draft.description);
      };
      expect(
        (
          await request(old, historic, "/api/instance/approval", "PUT", {
            level: "none",
          })
        ).statusCode,
      ).toBe(204);
      await rule(historic, "before-upgrade", false);
      const receipt = await ready(old, historic, "Historical receipt");
      const noOp = (
        await request(
          old,
          historic,
          `/api/change-sets/${receipt.setId}/previews/${String(receipt.revision)}`,
        )
      ).json<{ artifact: { plan: { writes: unknown[] } } }>();
      expect(noOp.artifact.plan.writes).toHaveLength(0);
      expect((await post(old, historic, receipt)).statusCode).toBe(201);
      expect(
        (
          await request(old, historic, "/api/instance/approval", "PUT", {
            level: "four-eyes",
          })
        ).statusCode,
      ).toBe(204);

      await rule(author, "independent-edit");
      const stageZone = async (subnet: string) => {
        const target = {
          environmentId: envId,
          subnetId: vnetId + "/subnets/" + subnet,
        };
        const { token, proposalKey } = (
          await request(
            old,
            author,
            "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
          )
        ).json<ZoneProposal>();
        const staged = await request(
          old,
          author,
          "/api/zones/onboarding",
          "POST",
          {
            ...target,
            token,
            proposalKey,
            name: subnet,
            includeDns: false,
            egressPosture: "strict",
          },
        );
        expect(staged.statusCode, staged.body).toBe(200);
        const candidate = staged
          .json<RuleWorkspace>()
          .zones.find((value) => value.subnetId === target.subnetId);
        if (!candidate) throw new Error("Missing staged Zone");
        return candidate;
      };
      const candidate = await stageZone("blue");
      const draft = await describe(
        author,
        await ready(old, author, "Mixed reviewed draft"),
      );
      expect((await decide(old, author, draft, "submit")).statusCode).toBe(204);
      expect((await decide(old, reviewer, draft, "approve")).statusCode).toBe(
        204,
      );

      // On 032 the older receipt and Zone completeness guards still decide these cases.
      await expect(attemptIncompleteOnboarding(draft, 2)).rejects.toThrow(
        "version_requires_tool_path_review",
      );
      await expect(
        attemptIncompleteOnboarding(draft, 2, "0".repeat(64)),
      ).rejects.toThrow("Version omitted an onboarded Zone");

      await migrate(db);
      expect(await oldDb.hasRequiredSchema(previous)).toBe(true);
      const who = (id: string, cookies: Cookies) => ({
        id,
        name: "Editor " + id,
        sessionHash: createHash("sha256")
          .update(cookies["__Host-nsgfw-session"])
          .digest("base64url"),
      });
      await expect(
        oldDb.commitVersion(
          previous,
          who(authorId, author),
          {
            tenantId,
            publicOrigin: origin,
            paths: options.paths,
            accessContact: options.accessContact,
          },
          draft,
          options.commitPrecheck,
        ),
      ).rejects.toThrow(
        "Onboarding requires a writer handover aware publisher",
      );
      expect(
        (
          await db
            .selectFrom("rule_base_version")
            .select("number")
            .orderBy("number")
            .execute()
        ).map((row) => row.number),
      ).toEqual([0, 1]);

      await restartServer("app", {
        db: current,
        readWriterEvidence: writerFixture(1),
      });
      expect((await post(old, historic, receipt)).statusCode).toBe(200);
      expect((await post(app, historic, receipt)).statusCode).toBe(200);
      const read = () =>
        request(
          app,
          author,
          `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}/handover`,
        );
      const review = (await read()).json<HandoverReview>();
      expect(review).toMatchObject({ required: true, stale: true });
      expect(
        (
          await decide(app, author, draft, "submit", {
            handoverKey: review.key,
          })
        ).statusCode,
      ).toBe(204);
      const id = (await read()).json<HandoverReview>().confirmation?.id;
      if (!id) throw new Error("Missing handover");
      const approvals = () =>
        sql<{ scope: string; handover: string | null }>`
        select scope, artifact->>'handoverConfirmationId' as handover from change_set_approval
        where set_id=${draft.setId} and invalidated_at is null order by scope`.execute(
          db,
        );
      const unaffected = { scope: "zone:" + zone.id, handover: null };
      expect((await approvals()).rows).toEqual([unaffected]);
      const zoneScope = "zone:" + candidate.id;
      const auditUrl = (scope: string) =>
        "/api/audit-log?scope=" + encodeURIComponent(scope);
      type ReviewAudit = {
        entries: {
          action: string;
          actorId: string;
          setId: string;
          scopes: string[];
          reason: string;
        }[];
      };
      const auditFor = async (scope: string) =>
        (await request(old, historic, auditUrl(scope)))
          .json<ReviewAudit>()
          .entries.filter(
            (entry) =>
              entry.actorId === approverId && entry.setId === draft.setId,
          );
      const oldRemark = '032 review · Überprüfung "Scope"';
      expect(
        (
          await request(
            old,
            reviewer,
            "/api/change-sets/" + draft.setId + "/decision",
            "POST",
            {
              decision: "withdraw",
              revision: draft.revision,
            },
          )
        ).statusCode,
      ).toBe(204);
      expect((await approvals()).rows).toEqual([]);
      expect(
        (await auditFor(unaffected.scope)).find(
          (entry) => entry.action === "withdraw",
        )?.scopes,
      ).toEqual([unaffected.scope]);

      for (let attempt = 0; attempt < 2; attempt++) {
        expect(
          (
            await decide(old, reviewer, draft, "approve", {
              comment: oldRemark,
            })
          ).statusCode,
        ).toBe(204);
        expect((await approvals()).rows).toEqual([unaffected]);
      }
      const partialAudit = async (scope: string) =>
        (await auditFor(scope)).filter(
          (entry) => entry.action === "approve" && entry.reason === oldRemark,
        );
      expect(
        (await partialAudit(unaffected.scope)).map(({ scopes }) => scopes),
      ).toEqual([[unaffected.scope], [unaffected.scope]]);
      expect(await partialAudit(zoneScope)).toEqual([]);

      const edgeViewerId = randomUUID();
      const edgeViewer = await session(edgeViewerId, false);
      expect(
        (
          await request(old, historic, "/api/access/assignments", "PUT", {
            kind: "user",
            principalId: edgeViewerId,
            scope: unaffected.scope,
            role: "viewer",
          })
        ).statusCode,
      ).toBe(204);
      const scopedAudit = (
        await request(old, edgeViewer, auditUrl(unaffected.scope))
      ).json<ReviewAudit>();
      expect(
        scopedAudit.entries
          .filter((entry) => entry.reason === oldRemark)
          .map(({ scopes }) => scopes),
      ).toEqual([[unaffected.scope], [unaffected.scope]]);
      const boundOnlyId = randomUUID();
      const boundOnly = await session(boundOnlyId, false);
      expect(
        (
          await request(old, historic, "/api/access/assignments", "PUT", {
            kind: "user",
            principalId: boundOnlyId,
            scope: "vnet:" + vnetId,
            role: "approver",
          })
        ).statusCode,
      ).toBe(204);
      expect((await decide(old, boundOnly, draft, "approve")).statusCode).toBe(
        500,
      );
      expect((await approvals()).rows).toEqual([unaffected]);
      const boundOnlyAudit = (
        await sql`select from audit_entry
        where "actorId"=${boundOnlyId} and "setId"=${draft.setId} and action='approve' and result='success'`.execute(
          db,
        )
      ).rows;
      expect(boundOnlyAudit).toEqual([]);
      expect(
        (
          await decide(app, boundOnly, draft, "approve", {
            handoverConfirmationId: id,
          })
        ).statusCode,
      ).toBe(204);
      const boundRow = () =>
        sql<{ id: string; invalidated_at: Date | null }>`
        select id,invalidated_at from change_set_approval
        where set_id=${draft.setId} and approver_id=${boundOnlyId} order by id`.execute(
          db,
        );
      const approvedBound = (await boundRow()).rows;
      expect(approvedBound).toHaveLength(1);
      expect(approvedBound[0]?.invalidated_at).toBeNull();
      expect((await decide(old, boundOnly, draft, "approve")).statusCode).toBe(
        500,
      );
      expect((await boundRow()).rows).toEqual(approvedBound);
      expect(
        (
          await request(
            old,
            boundOnly,
            "/api/change-sets/" + draft.setId + "/decision",
            "POST",
            {
              decision: "withdraw",
              revision: draft.revision,
            },
          )
        ).statusCode,
      ).toBe(204);
      expect((await boundRow()).rows[0]?.invalidated_at).toBeTruthy();
      expect((await approvals()).rows).toEqual([unaffected]);
      expect(
        (
          await post(app, author, { ...draft, handoverConfirmationId: id })
        ).json(),
      ).toMatchObject({ reason: "approvalRequired" });
      expect(
        (
          await decide(app, reviewer, draft, "approve", {
            handoverConfirmationId: id,
          })
        ).statusCode,
      ).toBe(204);
      expect((await approvals()).rows).toEqual(
        expect.arrayContaining([
          unaffected,
          { scope: "zone:" + candidate.id, handover: id },
        ]),
      );
      const approvedRows = (await approvals()).rows;
      expect(
        (await decide(old, reviewer, draft, "approve", { comment: oldRemark }))
          .statusCode,
      ).toBe(204);
      expect((await approvals()).rows).toEqual(approvedRows);
      expect(
        (await partialAudit(unaffected.scope)).map(({ scopes }) => scopes),
      ).toEqual([[unaffected.scope], [unaffected.scope], [unaffected.scope]]);
      expect(await partialAudit(zoneScope)).toEqual([]);
      // Model an active row from the pre-fix 033 implementation. Commit independently
      // checks the artifact even though current inserts also carry a database fence.
      await sql`update change_set_approval set artifact=artifact-'handoverConfirmationId'
        where set_id=${draft.setId} and scope=${"zone:" + candidate.id} and invalidated_at is null`.execute(
        db,
      );
      expect(
        (
          await post(app, author, { ...draft, handoverConfirmationId: id })
        ).json(),
      ).toMatchObject({ reason: "approvalRequired" });
      expect(
        (
          await decide(app, reviewer, draft, "approve", {
            handoverConfirmationId: id,
          })
        ).statusCode,
      ).toBe(204);
      expect(
        (await post(app, author, { ...draft, handoverConfirmationId: id }))
          .statusCode,
      ).toBe(201);
      expect(
        (await post(app, author, { ...draft, handoverConfirmationId: id }))
          .statusCode,
      ).toBe(200);

      expect(
        (
          await request(old, historic, "/api/instance/approval", "PUT", {
            level: "none",
          })
        ).statusCode,
      ).toBe(204);
      await rule(historic, "after-upgrade");
      const unaffectedDraft = await ready(
        old,
        historic,
        "Unrelated publication after upgrade",
      );
      expect((await post(old, historic, unaffectedDraft)).statusCode).toBe(201);
      await stageZone("green");
      const cleanDraft = await ready(
        old,
        author,
        "Onboarding with no writer findings",
      );
      await restartServer("app", {
        db: current,
        readWriterEvidence: () =>
          Promise.resolve([
            { source: "markers", status: "complete", findings: [] },
            { source: "resourceChanges", status: "complete", findings: [] },
            { source: "activityLog", status: "complete", findings: [] },
          ]),
      });
      expect((await post(app, author, cleanDraft)).statusCode).toBe(201);
      await verifyAuditIfDue(db);
      const verification = await db
        .selectFrom("audit_verification")
        .selectAll()
        .executeTakeFirstOrThrow();
      const tail = await db
        .selectFrom("audit_entry")
        .select("id")
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirstOrThrow();
      expect(verification).toMatchObject({
        broken_id: null,
        checked: tail.id,
        through_id: tail.id,
      });
    } finally {
      await old.close();
      await restartServer("app", {});
      await Promise.all([previous.destroy(), current.destroy()]);
      await sql`drop owned by ${serving}`.execute(db);
      await sql`drop role ${serving}`.execute(db);
    }
  },
);
