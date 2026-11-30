import { checkRecovery } from "../src/index.js";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { anyAddress, anyService, ruleBaseSchema } from "@nsgfw/model";
import { createTranslationSnapshot } from "@nsgfw/engine";
import {
  auditTransaction,
  migrate,
  migrateJobQueue,
  openDatabase,
  publishVersion,
  replaceSession,
  runRuleExpiry,
  requireAuditRuntime,
  type AuditEntry,
} from "../src/index.js";
import { reviewToolPaths } from "../src/tool-paths.js";
import { ruleBaseValues, translationValues } from "../src/version-values.js";
import { buildAppServer } from "../../../apps/server/src/http.js";

// The production worker always uses its Instance's pgboss schema.
it("starts the worker with configured Tool paths and commits expiry under the restricted runtime Role", async ({
  onTestFinished,
}) => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL required");
  const suffix = randomUUID().replaceAll("-", "");
  const database = "expiry_" + suffix,
    role = "expiry_worker_" + suffix;
  const root = openDatabase(process.env.DATABASE_URL, "migrate");
  // DROP DATABASE waits for a PostgreSQL checkpoint. Its cleanup budget is
  // independent of the worker startup and REST assertions.
  onTestFinished(async () => {
    try {
      await sql`drop database if exists ${sql.id(database)}`.execute(root);
      await sql`drop role if exists ${sql.id(role)}`.execute(root);
    } finally {
      await root.destroy();
    }
  }, 360000);
  const address = new URL(process.env.DATABASE_URL);
  address.pathname = "/" + database;
  const owner = openDatabase(address.href, "migrate");
  const writerAddress = new URL(address);
  writerAddress.searchParams.set("options", "-c role=" + role);
  const writer = openDatabase(writerAddress.href);
  const tenant = randomUUID(),
    actor = randomUUID(),
    cookie = randomBytes(32).toString("base64url");
  const cookies = { "__Host-nsgfw-session": cookie };
  let worker: ReturnType<typeof spawn> | undefined;
  let app: Awaited<ReturnType<typeof buildAppServer>> | undefined;
  try {
    await sql`create database ${sql.id(database)}`.execute(root);
    await sql`create role ${sql.id(role)}`.execute(root);
    await sql`grant ${sql.id(role)} to current_user`.execute(root);
    await migrate(owner);
    await checkRecovery(owner, recoveryProbe);
    await migrateJobQueue(address.href);
    const queueGrants = await readFile(
      new URL("../../../scripts/grant-pgboss-runtime.sql", import.meta.url),
      "utf8",
    );
    await sql
      .raw(
        queueGrants
          .replace(/^\\set ON_ERROR_STOP on\r?$/m, "")
          .replaceAll(':"runtime_role"', role),
      )
      .execute(owner);
    await sql`grant select on admin_tool_paths, kysely_migration, audit_entry, audit_stdout, auth_session, user_preferences, scope_assignment, access_scope, rule_expiry_action, rule_expiry_notice, change_set, rule_operation, zone_operation, folder_operation, internal_space_operation, rule_base_version, version_commit, rule_base_value, instance_commit_policy, version_fact, version_translation, legacy_version_translation, environment, environment_member, permission_check, deployed_state, network_observation, inventory_poll, inventory_zone_flag, preview_request, change_set_preview to ${sql.id(role)}`.execute(
      owner,
    );
    await sql`grant insert on audit_entry,rule_expiry_action,rule_expiry_notice,user_preferences,change_set,rule_operation,rule_base_version,version_commit,version_fact,rule_base_value to ${sql.id(role)}`.execute(
      owner,
    );
    for (const grant of [
      "select,update(checked_at,check_pending,since,reason,object_id,client_id,identity_pending,observed_object_id,observed_client_id,pending_marker,handled_markers,azure_version,version_floor) on instance_recovery",
      "select(id) on nsgfw_instance",
      "select,delete on scheduled_commit",
      "select,delete on scope_approval_level",
      "select,update(refresh_until) on bearer_membership",
      "select,insert,update(revision,policy_pending,submitted_at,policy_review),delete on change_set_submission",
      "select,update(invalidated_at) on change_set_approval",
      "select(tenant_id,overrides) on instance_settings",
      "select,insert(environment_id,version) on arm_deployment",
      "select on current_change_set,object_operation,zone_pin_revision,rebase_conflict,superseded_operation",
      "update(theme) on user_preferences",
      "update(description,discarded,base_version,revision,rebase_positions) on change_set",
      "update(set_id,token) on current_change_set",
      "insert,update on rebase_conflict",
      "insert on superseded_operation",
      "insert,delete on rule_operation,object_operation",
      "delete on zone_operation,zone_pin_revision",
      "select,update(request_id,checked_at,through_id,checked,broken_id,recovery_id,anchor_id,anchor_hash) on audit_verification",
      "select,delete on bearer_denial",
      "update(delivered) on audit_stdout",
      "update(end_version) on version_fact,rule_base_value",
      "update(approval_level) on instance_commit_policy",
      "update(idle_until) on auth_session",
      "insert,update,delete on preview_request",
      "insert on change_set_preview",
    ]) {
      await sql`grant ${sql.raw(grant)} to ${sql.id(role)}`.execute(owner);
    }
    await requireAuditRuntime(writer, true);
    await replaceSession(owner, undefined, {
      session_hash: createHash("sha256").update(cookie).digest("base64url"),
      tenant_id: tenant,
      object_id: actor,
      display_name: "Operator",
      instance_admin: true,
    });
    const rule = {
      name: "Temporary",
      source: [anyAddress.id],
      destination: [anyAddress.id],
      service: [anyService.id],
      owner: { kind: "user", id: actor },
      enabled: true,
      comment: "",
      ticketReference: "",
      expiryDate: "2000-01-01",
    };
    const base = ruleBaseSchema.parse({
      zones: [],
      addresses: [],
      services: [],
      serviceGroups: [],
      rules: [
        { ...rule, id: "allow", action: "allow" },
        { ...rule, id: "deny", action: "deny" },
      ],
    });
    const snapshot = createTranslationSnapshot(base, {
      applicationGatewayV2SubnetIds: [],
      outsideZonePrefixes: [],
    });
    const set = await owner
      .insertInto("change_set")
      .values({
        tenant_id: tenant,
        owner_id: actor,
        base_version: 0,
        revision: 1,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const paths = [
      {
        source: { address: "192.0.2.2" },
        destination: { address: "192.0.2.3" },
        protocol: "tcp",
        port: 443,
      },
    ] as const;
    await auditTransaction(owner, (trx, record) =>
      publishVersion(
        trx,
        1,
        { id: actor, name: "Operator" },
        {
          setId: set.id,
          revision: 1,
          token: randomUUID(),
          description: "Temporary access",
        },
        ruleBaseValues(base),
        translationValues(snapshot),
        reviewToolPaths(set.id, 1, { revision: 0, additions: [] }, paths)
          .reviewKey,
        snapshot,
        record,
      ),
    );
    // An editor opened this private edit before the fixture's expiry date.
    const draft = await owner
      .insertInto("change_set")
      .values({
        tenant_id: tenant,
        owner_id: actor,
        base_version: 1,
        revision: 1,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await owner
      .insertInto("current_change_set")
      .values({ tenant_id: tenant, owner_id: actor, set_id: draft.id })
      .execute();
    await owner
      .insertInto("rule_operation")
      .values({
        set_id: draft.id,
        revision: 1,
        rule_id: "allow",
        author_tenant: tenant,
        author_id: actor,
        verb: "edit",
        value: JSON.stringify({ ...base.rules[0], name: "Private name" }),
        previous_id: null,
        next_id: null,
      })
      .execute();
    await sql`revoke insert on audit_entry from ${sql.id(role)}`.execute(owner);
    const failure: unknown = await runRuleExpiry(writer, { paths }).catch(
      (error: unknown) => error,
    );
    if (!(failure instanceof AggregateError))
      throw Error("Expected rollback of both expiries");
    expect((failure.errors as Error[]).map((error) => error.message)).toEqual([
      "permission denied for table audit_entry",
      "permission denied for table audit_entry",
    ]);
    expect(
      (
        await sql<{
          number: number;
        }>`select number from version_commit`.execute(owner)
      ).rows.map((v) => v.number),
    ).toEqual([1]);
    expect(
      (await sql`select set_id from rule_expiry_action`.execute(owner)).rows,
    ).toEqual([]);
    expect(
      await owner
        .selectFrom("change_set")
        .select("base_version")
        .where("id", "=", draft.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ base_version: 1 });
    expect(
      (
        await sql`select id from rebase_conflict where set_id=${draft.id}`.execute(
          owner,
        )
      ).rows,
    ).toHaveLength(0);
    await sql`grant insert on audit_entry to ${sql.id(role)}`.execute(owner);
    app = await buildAppServer(undefined, {
      db: writer,
      tenantId: tenant,
      origin: "https://expiry.example",
      accessContact: "Ops",
      identityProvider: {
        authorizationUrl() {
          throw Error("Unused");
        },
        redeem() {
          throw Error("Unused");
        },
      },
    });
    await app.ready();
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const endpoint = listener.address();
    if (!endpoint || typeof endpoint === "string")
      throw Error("Missing worker health port");
    await new Promise<void>((resolve) => {
      listener.close(() => {
        resolve();
      });
    });
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !key.startsWith("ENTRA_") &&
            ![
              "PUBLIC_ORIGIN",
              "ACCESS_CONTACT",
              "NSGFW_TOOL_SUBNET_IDS",
            ].includes(key),
        ),
      ),
      DATABASE_URL: writerAddress.href,
      HEALTH_PORT: String(endpoint.port),
      NSGFW_TOOL_PATHS: JSON.stringify(paths),
    };
    worker = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("../../../scripts/test-recovery-probe.ts", import.meta.url),
        ),
        "--role",
        "worker",
      ],
      { env, windowsHide: true },
    );
    let output = "";
    worker.stderr?.on("data", (data) => {
      output += String(data);
    });
    worker.stdout?.on("data", (data) => {
      output += String(data);
    });
    const api = app;
    await expect
      .poll(
        async () => {
          if (worker?.exitCode != null) throw Error("Worker exited: " + output);
          const report = await api.inject({
            url: "/api/instance/rule-expiry",
            cookies,
          });
          if (report.statusCode !== 200)
            throw Error(
              "Expiry report returned " +
                String(report.statusCode) +
                ": " +
                report.body,
            );
          return report
            .json<{ prepared?: { ruleId: string }[] }>()
            .prepared?.map((p) => p.ruleId);
        },
        { timeout: 20000 },
      )
      .toEqual(["deny"]);
    // This worker has never observed these API/deployment fields in configuration or history.
    expect(
      (
        await sql`select id from version_fact where kind='setting' and id in
      ('publicOrigin','toolClientId','toolSubnetIds','accessContact')`.execute(
          writer,
        )
      ).rows,
    ).toEqual([]);
    const versions = await api.inject({
      url: "/api/versions/compare?from=1&to=2",
      cookies,
    });
    expect(versions.statusCode, versions.body + output).toBe(200);
    expect(
      versions
        .json<{ changes: { kind: string }[] }>()
        .changes.filter((row) => row.kind === "rule"),
    ).toEqual([
      expect.objectContaining({
        id: "allow",
        after: expect.objectContaining({ enabled: false }) as unknown,
      }),
    ]);
    const log = await api.inject({
      url: "/api/audit-log?q=tool%3Arule-expiry",
      cookies,
    });
    const entries = log.json<{ entries: AuditEntry[] }>().entries;
    expect(entries.map((e) => e.action).sort()).toEqual([
      "commit",
      "prepareExpiredDeny",
      "rebaseChangeSet",
    ]);
    expect(entries[0]?.previousHash).toBe(entries[1]?.hash);
    expect(entries[1]?.previousHash).toBe(entries[2]?.hash);
    expect(entries.find((e) => e.action === "rebaseChangeSet")).toMatchObject({
      actorId: "tool:rule-expiry",
      setId: draft.id,
    });
    expect(
      await owner
        .selectFrom("change_set")
        .select("base_version")
        .where("id", "=", draft.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ base_version: 2 });
    expect(
      (
        await sql`select entity_id, theirs->>'enabled' as enabled,ours->>'name' as name from rebase_conflict where set_id=${draft.id} and resolved_revision is null`.execute(
          writer,
        )
      ).rows,
    ).toEqual([{ entity_id: "allow", enabled: "false", name: "Private name" }]);
  } finally {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const stopped = once(worker, "exit");
      worker.kill();
      await stopped;
    }
    await app?.close();
    await writer.destroy();
    await owner.destroy();
  }
}, 40000);
