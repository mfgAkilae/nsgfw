import { checkRecovery } from "../src/index.js";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FileMigrationProvider,
  Migrator,
  type Migration,
} from "kysely/migration";
import { anyAddress, anyService } from "@nsgfw/model";
import { Writable } from "node:stream";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { sql } from "kysely";
import { buildAppServer } from "../../../apps/server/src/http.js";
import {
  auditHash,
  armWriteWaits,
  hasRequiredSchema,
  auditTransaction,
  migrate,
  openDatabase,
  replaceSession,
  requireAuditRuntime,
  flushAuditStdout,
  verifyAuditIfDue,
  type AuditEntry,
} from "@nsgfw/db";

const url = process.env.DATABASE_URL;
if (!url) throw Error("DATABASE_URL is required for audit tests.");
const suffix = randomUUID().replaceAll("-", ""),
  schema = "audit_" + suffix,
  role = "writer_" + suffix;
const origin = "https://audit.example.test",
  tenantId = "fixture";
const root = openDatabase(url, "migrate");
const scoped = new URL(url);
scoped.searchParams.set("options", "-c search_path=" + schema);
const owner = openDatabase(scoped.href, "migrate");
scoped.searchParams.set(
  "options",
  "-c default_transaction_isolation=serializable -c search_path=" +
    schema +
    " -c role=" +
    role,
);
const writer = openDatabase(scoped.href);
const paths = [
  {
    source: { address: "192.0.2.4" },
    destination: { address: "198.51.100.53" },
    protocol: "udp" as const,
    port: 53,
  },
];
let app: Awaited<ReturnType<typeof buildAppServer>>;
const identifiers = { schema: sql.id(schema), role: sql.id(role) };
const legacySet = randomUUID(),
  legacyToken = randomUUID(),
  oldSessionCookie = randomBytes(32).toString("base64url"),
  legacyOwner = "principal-410";
async function migrateThrough(
  name: string,
  db = owner,
  migrationSchema = schema,
) {
  const legacy = new Migrator({
    db,
    migrationTableSchema: migrationSchema,
    provider: new FileMigrationProvider({
      fs,
      path,
      import: (file) => import(pathToFileURL(file).href) as Promise<Migration>,
      migrationFolder: fileURLToPath(
        new URL("../dist/migrations/", import.meta.url),
      ),
    }),
  });
  const { error } = await legacy.migrateTo(name);
  if (error)
    throw new Error("Cannot migrate through " + name, { cause: error });
}
async function seedLegacyDraft() {
  await migrateThrough("010-zone-onboarding");
  const zone = {
    id: "legacy-zone",
    name: "Legacy",
    environmentId: "old-env",
    vnetId: "old-vnet",
    subnetId: "old-subnet",
    managedNsgId: "old-nsg",
    prefixes: ["10.10.0.0/24"],
    settings: {
      egressPosture: "strict",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  };
  await owner
    .insertInto("rule_base_value")
    .values({
      kind: "zone",
      id: zone.id,
      first_version: 0,
      end_version: null,
      value: JSON.stringify(zone),
    })
    .execute();
  await owner
    .insertInto("user_preferences")
    .values({ tenant_id: tenantId, object_id: legacyOwner })
    .execute();
  await sql`insert into auth_session(session_hash, tenant_id, object_id, display_name, instance_admin)
    values (${createHash("sha256").update(oldSessionCookie).digest("base64url")}, ${tenantId}, ${legacyOwner}, 'Legacy admin', true)`.execute(
    owner,
  );
  await owner
    .insertInto("change_set")
    .values({
      id: legacySet,
      tenant_id: tenantId,
      owner_id: legacyOwner,
      base_version: 0,
      revision: 1,
    })
    .execute();
  await owner
    .insertInto("current_change_set")
    .values({
      set_id: legacySet,
      tenant_id: tenantId,
      owner_id: legacyOwner,
      token: legacyToken,
    })
    .execute();
  const rule = {
    id: "legacy-rule",
    name: "Legacy Rule",
    action: "deny",
    source: [zone.id],
    destination: [anyAddress.id],
    service: [anyService.id],
    owner: { kind: "group", id: "net" },
    enabled: true,
    ticketReference: "",
    comment: "",
  };
  await owner
    .insertInto("rule_operation")
    .values({
      set_id: legacySet,
      revision: 1,
      verb: "create",
      rule_id: rule.id,
      author_tenant: tenantId,
      author_id: legacyOwner,
      previous_id: null,
      next_id: null,
      value: JSON.stringify(rule),
    })
    .execute();
}
beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await seedLegacyDraft();
  await sql`create role ${identifiers.role}`.execute(root);
  await sql`grant ${identifiers.role} to current_user`.execute(root);
  await sql`grant select,insert on object_operation to ${identifiers.role}`.execute(
    owner,
  );
  await migrateThrough("011-audit-log");
  await sql`grant usage on schema ${identifiers.schema} to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select, insert on audit_entry to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select,update(delivered) on audit_stdout to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select,insert,update,delete on auth_session,user_preferences,login_attempt to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select on rule_base_version,rule_base_value,version_translation,rule_operation,zone_operation,zone_pin_revision,object_operation to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select,update on change_set,current_change_set to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select,insert,update,delete on preview_request to ${identifiers.role}`.execute(
    owner,
  );
  expect(
    (
      await sql<{
        safe: boolean;
      }>`select audit_runtime_is_safe(current_user) as safe`.execute(writer)
    ).rows[0]?.safe,
  ).toBe(true);
  // Emit an entry using only the Audit writer contract available on schema 011.
  await auditTransaction(writer, (_trx, record) => {
    record({
      tenantId,
      actorId: "principal-510",
      actor: "Operator 510",
      kind: "access",
      action: "signIn",
      subject: "Session",
      reason: "Signed in to the console",
      result: "success",
      scopes: ["instance"],
    });
  });
  const published = await writer
    .selectFrom("audit_entry")
    .selectAll()
    .executeTakeFirstOrThrow();
  await migrateThrough("012-history-zone-operations");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("012b-history-retirement-guard");
  // The existing #80 API publisher has table INSERT. After upgrade it may dispatch
  // an Environment and Version, while only workers can report a confirmed write.
  await sql`grant insert on version_commit,deployed_state to ${identifiers.role}`.execute(
    owner,
  );
  await migrateThrough("013-scope-assignments");
  await sql`grant select,insert,update,delete on scope_assignment to ${identifiers.role}`.execute(
    owner,
  );
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("013b-audit-verification");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("015-rule-expiry");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("015c-bearer-refresh");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("016-retired-vnet-scopes");
  await sql`grant select on access_scope to ${identifiers.role}`.execute(owner);
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("016b-retired-scope-read");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("017-tool-paths");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("017a-deployment-reads");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("017b-deployment-recovery");
  expect(await hasRequiredSchema(owner)).toBe(false);
  // The previous API already recorded approval choices. Migration 018 adds SELECT.
  await sql`grant insert on instance_approval_event to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant delete on zone_operation to ${identifiers.role}`.execute(
    owner,
  );
  await migrateThrough("018-admin-settings");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await migrateThrough("019-policy-settings");
  expect(await hasRequiredSchema(owner)).toBe(false);
  const leaseEnv = randomUUID(),
    oldLease = randomUUID();
  await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
    values(${leaseEnv},'upgrade-fixture','Workload','{}','ARM','nsg','rg','verified',now(),now())`.execute(
    owner,
  );
  await sql`insert into arm_environment_lease values(${leaseEnv},${oldLease},clock_timestamp()+interval '1 hour')`.execute(
    owner,
  );
  await migrateThrough("020b-write-order-cycle");
  expect(
    (
      await sql`select to_regclass('zone_import_snapshot') as relation`.execute(
        owner,
      )
    ).rows,
  ).toEqual([{ relation: null }]);
  await migrateThrough("021b-import-review");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await sql`grant insert on rule_base_version to ${identifiers.role}`.execute(
    owner,
  );
  await migrateThrough("022-deployment-prechecks");
  expect(
    await writer.selectFrom("nsgfw_instance").select("id").execute(),
  ).toHaveLength(1);
  await expect(
    writer.selectFrom("nsgfw_instance").select("singleton").execute(),
  ).rejects.toThrow(/permission denied/);
  expect(await hasRequiredSchema(owner)).toBe(false);
  const crossingOwner = randomUUID();
  await owner.transaction().execute(async (trx) => {
    await sql`select set_config('nsgfw.arm_write_order','020',true)`.execute(
      trx,
    );
    const renewed =
      await sql`insert into arm_environment_lease values(${leaseEnv},${crossingOwner},clock_timestamp()+interval '1 hour')
      on conflict(environment_id) do update set owner=excluded.owner,expires_at=excluded.expires_at
      where arm_environment_lease.expires_at<=clock_timestamp() and arm_environment_lease.owner=${oldLease} returning owner`.execute(
        trx,
      );
    expect(renewed.rows).toEqual([{ owner: crossingOwner }]);
  });
  await migrateThrough("022a-regional-write-attempts");
  expect(await hasRequiredSchema(owner)).toBe(false);
  await sql`grant select, update(approval_level) on instance_commit_policy to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select on rebase_conflict to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select(number,engine_version) on version_commit to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select on change_set_preview,network_observation to ${identifiers.role}`.execute(
    owner,
  );
  if (process.env.NSGFW_PREVIOUS_ROOT) {
    const cookies = { "__Host-nsgfw-session": oldSessionCookie };
    await withRollingApi(async (oldApi) => {
      const previous = await oldApi.inject({
        url: "/api/change-sets/current/preview",
        cookies,
      });
      expect(previous.statusCode, previous.body).toBe(200);
      expect(previous.json()).toMatchObject({
        setId: legacySet,
        token: JSON.stringify([legacyToken, 0]),
      });
    });
  }
  // Column-granted publishers must keep their receipt contract across 023.
  await sql`revoke insert on version_commit from ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant insert(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version,tool_path_review) on version_commit to ${identifiers.role}`.execute(
    owner,
  );
  await migrate(owner);
  // A 022a-only writer is fenced even after a successful tag check.
  await checkRecovery(owner, recoveryProbe);
  await owner.transaction().execute(async (trx) => {
    await sql`select set_config('nsgfw.arm_write_order','020',true),set_config('nsgfw.arm_regional_worker','022a',true)`.execute(
      trx,
    );
    expect(
      (
        await sql`insert into arm_environment_lease values(${leaseEnv},gen_random_uuid(),now()+interval '1 minute') on conflict (environment_id) do update set owner=excluded.owner returning owner`.execute(
          trx,
        )
      ).rows,
    ).toEqual([]);
  });
  // A 031 worker understands Recovery and Handover but binds peers to a Version.
  await owner.transaction().execute(async (trx) => {
    await sql`select set_config('nsgfw.arm_write_order','020',true),set_config('nsgfw.arm_regional_worker','022a',true),
      set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true)`.execute(
      trx,
    );
    const legacy =
      await sql`insert into arm_environment_lease values(${leaseEnv},gen_random_uuid(),now()+interval '1 minute')
      on conflict(environment_id) do update set owner=excluded.owner returning owner`.execute(
        trx,
      );
    expect(legacy.rows).toEqual([]);
  });
  expect(await hasRequiredSchema(owner)).toBe(true);
  const former = await sql<{
    owner: string;
    expired: boolean;
  }>`select owner,expires_at<=clock_timestamp() expired from arm_environment_lease where environment_id=${leaseEnv}`.execute(
    owner,
  );
  expect(former.rows).toEqual([{ owner: crossingOwner, expired: true }]);
  const oldClaim =
    await sql`insert into arm_environment_lease values(${leaseEnv},gen_random_uuid(),clock_timestamp()+interval '45 seconds')
    on conflict(environment_id) do update set owner=excluded.owner,expires_at=excluded.expires_at
    where arm_environment_lease.expires_at<=clock_timestamp() returning owner`.execute(
      owner,
    );
  expect(oldClaim.rows).toEqual([]);
  await owner.transaction().execute(async (trx) => {
    await sql`select set_config('nsgfw.arm_write_order','020',true)`.execute(
      trx,
    );
    const priorWorker =
      await sql`insert into arm_environment_lease values(${leaseEnv},gen_random_uuid(),clock_timestamp()+interval '45 seconds')
      on conflict(environment_id) do update set owner=excluded.owner,expires_at=excluded.expires_at
      where arm_environment_lease.expires_at<=clock_timestamp() returning owner`.execute(
        trx,
      );
    expect(priorWorker.rows).toEqual([]);
  });
  await sql`delete from environment where id=${leaseEnv}`.execute(owner);
  // A pre-existing grant to the view survives the upgrade without granting
  // the reader access to the Version facts behind it.
  expect(
    (await sql`select count(*) from access_scope`.execute(writer)).rows,
  ).toHaveLength(1);
  const access = await sql<{
    can_dispatch: boolean;
    can_read_error: boolean;
    can_read_last_error: boolean;
    can_read_success: boolean;
    can_read_settle: boolean;
    can_enqueue: boolean;
    can_consume: boolean;
    can_lease: boolean;
    can_read_operation: boolean;
    can_complete: boolean;
    can_confirm: boolean;
    can_onboard: boolean;
    can_resolve_space: boolean;
  }>`select
    has_column_privilege(current_user,'arm_deployment','version','INSERT') as can_dispatch,
    has_column_privilege(current_user,'arm_resource_write','error','SELECT') as can_read_error,
    has_column_privilege(current_user,'arm_resource_write','last_error','SELECT') as can_read_last_error,
    has_column_privilege(current_user,'arm_resource_write','succeeded_at','SELECT') as can_read_success,
    has_column_privilege(current_user,'arm_resource_write','legacy_settle','SELECT') as can_read_settle,
    has_table_privilege(current_user,'arm_deployment_retry','INSERT') as can_enqueue,
    has_table_privilege(current_user,'arm_deployment_retry','DELETE') as can_consume,
    has_table_privilege(current_user,'arm_environment_lease','UPDATE') as can_lease,
    has_column_privilege(current_user,'arm_resource_write','operation','SELECT') as can_read_operation,
    has_column_privilege(current_user,'arm_deployment','status','UPDATE') as can_complete,
    (has_column_privilege(current_user,'deployed_state','arm_state','INSERT') or
     has_column_privilege(current_user,'deployed_state','confirmed_at','INSERT')) as can_confirm,
    has_table_privilege(current_user,'internal_space_operation','DELETE') as can_resolve_space,
    has_column_privilege(current_user,'deployed_state','value','INSERT') as can_onboard`.execute(
    writer,
  );
  expect(access.rows).toEqual([
    {
      can_dispatch: true,
      can_read_error: true,
      can_read_last_error: true,
      can_read_success: true,
      can_read_settle: true,
      can_enqueue: true,
      can_consume: false,
      can_lease: false,
      can_read_operation: false,
      can_complete: false,
      can_confirm: false,
      can_onboard: true,
      can_resolve_space: true,
    },
  ]);
  expect(
    (
      await owner
        .selectFrom("instance_commit_policy")
        .select("sharing_enabled")
        .executeTakeFirstOrThrow()
    ).sharing_enabled,
  ).toBe(false);
  expect(
    (
      await sql<{
        can_enable: boolean;
        can_attribute: boolean;
        can_mark_close_only: boolean;
        can_insert_whole_commit: boolean;
      }>`select
      has_column_privilege(current_user,'instance_commit_policy','sharing_enabled','UPDATE') as can_enable,
      has_column_privilege(current_user,'version_commit','actor_id','INSERT') as can_attribute,
      has_column_privilege(current_user,'version_commit','terraform_close_only','INSERT') as can_mark_close_only,
      has_table_privilege(current_user,'version_commit','INSERT') as can_insert_whole_commit`.execute(
        writer,
      )
    ).rows[0],
  ).toEqual({
    can_enable: false,
    can_attribute: true,
    can_mark_close_only: true,
    can_insert_whole_commit: false,
  });
  const upgradedMigrations = [
    "011-audit-log",
    "012-history-zone-operations",
    "012b-history-retirement-guard",
    "013-scope-assignments",
    "013b-audit-verification",
    "013c-arm-deployment",
    "014-rebase",
    "015-rule-expiry",
    "015a-session-auth-time",
    "015b-bearer-access",
    "015c-bearer-refresh",
    "016-retired-vnet-scopes",
    "016b-retired-scope-read",
    "017-tool-paths",
    "017a-deployment-reads",
    "017b-deployment-recovery",
    "018-admin-settings",
    "019-policy-settings",
    "020-write-order",
    "020b-write-order-cycle",
    "021-zone-import",
    "021b-import-review",
    "022-deployment-prechecks",
    "022a-regional-write-attempts",
    "023-change-set-coeditors",
    "024-zone-flows",
    "025-rule-hits",
    "026-drift-detection",
    "027-instance-recovery",
    "028-security-layers",
    "029-change-set-approval",
    "030-drift-resolution",
    "031-recovery-resolution",
    "032-peer-write-order",
  ];
  const ledger = await owner
    .selectFrom("kysely_migration")
    .select("name")
    .where("name", "in", upgradedMigrations)
    .orderBy("timestamp")
    .orderBy("name")
    .execute();
  expect(ledger.map((row) => row.name)).toEqual(upgradedMigrations);
  const principal = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by) values(${tenantId},'instance','user',${principal}::uuid,'viewer','upgrade-fixture')`.execute(
    writer,
  );
  await sql`delete from scope_assignment where tenant_id=${tenantId} and principal_id=${principal}::uuid`.execute(
    writer,
  );
  expect(
    (
      await sql<{
        generation: string;
      }>`select generation::text from scope_assignment_generation where tenant_id=${tenantId} and principal_id=${principal}::uuid`.execute(
        writer,
      )
    ).rows,
  ).toEqual([{ generation: "2" }]);

  expect(
    (
      await sql`select
    has_table_privilege(current_user,'zone_import_snapshot','SELECT') as can_read,
    has_table_privilege(current_user,'zone_import_snapshot','INSERT') as can_stage,
    has_table_privilege(current_user,'zone_import_snapshot','UPDATE') as can_change`.execute(
        writer,
      )
    ).rows,
  ).toEqual([{ can_read: true, can_stage: false, can_change: false }]);
  await sql`grant select,update(request_id) on audit_verification to ${identifiers.role}`.execute(
    owner,
  );
  await expect(requireAuditRuntime(writer)).rejects.toThrow("non-owner");
  await sql`grant select,delete,insert,update(attempts) on bearer_denial to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant select,insert(tenant_id,object_id,refresh_until),update(groups,checked_at,refresh_until)
    on bearer_membership to ${identifiers.role}`.execute(owner);
  await sql`grant update(anchor_hash) on audit_verification to ${identifiers.role}`.execute(
    owner,
  );
  await expect(requireAuditRuntime(writer)).rejects.toThrow("non-owner");
  await sql`revoke update(anchor_hash) on audit_verification from ${identifiers.role}`.execute(
    owner,
  );
  // The existing non-owner sign-in role keeps just its required new privileges.
  expect(
    (
      await sql<{
        ok: boolean;
      }>`select has_column_privilege(current_user,'instance_settings','bootstrap_seen','UPDATE') and
      not has_column_privilege(current_user,'instance_settings','overrides','UPDATE') as ok`.execute(
        writer,
      )
    ).rows[0]?.ok,
  ).toBe(true);
  expect(
    await writer
      .selectFrom("audit_entry")
      .selectAll()
      .executeTakeFirstOrThrow(),
  ).toEqual(published);
  await requireAuditRuntime(writer);
  app = await buildAppServer(undefined, {
    paths,
    commitPrecheck: () => Promise.resolve(null),
    db: writer,
    origin,
    tenantId,
    accessContact: "",
    identityProvider: {
      authorizationUrl() {
        throw Error("Unused");
      },
      redeem() {
        throw Error("Unused");
      },
    },
  });
  return () => app.close();
});
afterAll(async () => {
  await writer.destroy();
  await owner.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await sql`drop role if exists ${identifiers.role}`.execute(root);
  await root.destroy();
});
async function session(n: number | string, admin = true) {
  const token = randomBytes(32).toString("base64url");
  await replaceSession(writer, undefined, {
    session_hash: createHash("sha256").update(token).digest("base64url"),
    object_id: typeof n === "number" ? "principal-" + String(n) : n,
    display_name: "Operator " + String(n),
    tenant_id: tenantId,
    instance_admin: admin,
    auth_time: new Date(),
  });
  return { "__Host-nsgfw-session": token };
}
const prefs = (cookies: Record<string, string>, theme = "dark") =>
  app.inject({
    method: "PATCH",
    url: "/api/preferences",
    cookies,
    headers: { origin },
    payload: { language: "en", theme },
  });
const history = (cookies: Record<string, string>, query = "") =>
  app.inject({ url: "/api/audit-log" + query, cookies });

it("upgrades schema-019 Crossing deadlines and redacts legacy cycle errors", async () => {
  const crossingSchema = schema + "_crossing";
  const crossingUrl = new URL(url);
  crossingUrl.searchParams.set("options", "-c search_path=" + crossingSchema);
  const db = openDatabase(crossingUrl.href, "migrate");
  await root.schema.createSchema(crossingSchema).execute();
  try {
    await migrateThrough("019-policy-settings", db, crossingSchema);
    const env = randomUUID();
    const closer = "nsg:closing",
      opener = "nsg:opening";
    // Keep the historical deadline active regardless of migration runtime.
    const confirmedAt = new Date("2099-01-01T00:00:00.123Z");
    const dueAt = new Date(confirmedAt.getTime() + 10000);
    const cycle = "Not orderable. hidden Zone and packet";
    await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
      values (${env},${tenantId},'Crossing','{}','ARM','nsg','rg','verified',now(),now())`.execute(
      db,
    );
    await db
      .insertInto("user_preferences")
      .values({ tenant_id: tenantId, object_id: legacyOwner })
      .execute();
    for (const version of [1, 2, 3]) {
      const set = randomUUID();
      await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision)
        values (${set},${tenantId},${legacyOwner},${version - 1},1)`.execute(
        db,
      );
      await sql`insert into rule_base_version(number) values (${version})`.execute(
        db,
      );
      await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version,tool_path_review)
        values (${version},${set},1,'token','Legacy admin','Legacy deployment','','legacy',
          jsonb_build_object('reviewKey',repeat('a',64)))`.execute(db);
    }
    await sql`insert into version_fact(kind,id,value,first_version) values
      ('setting','settleSeconds','10',1),('setting','privateEndpointSettleSeconds','30',1)`.execute(
      db,
    );
    await sql`insert into arm_deployment(environment_id,version,status,error) values
      (${env},1,'superseded',null),(${env},2,'running',null),(${env},3,'failed',${cycle})`.execute(
      db,
    );
    await sql`insert into arm_resource_write
      (environment_id,version,id,position,resource_id,kind,dependencies,scopes,status,attempts,confirmed_at,due_at)
      values (${env},1,${closer},0,'closing','updateNsg','[]','[]','confirmed',1,${confirmedAt},${confirmedAt}),
        (${env},2,${opener},0,'opening','updateNsg','[]','[]','pending',0,null,${dueAt})`.execute(
      db,
    );

    await migrateThrough("031-recovery-resolution", db, crossingSchema);
    await sql`update arm_resource_write set engine_value='{"managedNsgId":"closing"}'
      where version=1 and id=${closer}`.execute(db);
    await sql`insert into deployed_state(environment_id,kind,resource_id,value) values
      (${env},'nsg','closing','{"managedNsgId":"closing"}'),(${env},'nsg','opening','{"managedNsgId":"opening"}')`.execute(
      db,
    );
    await migrate(db);
    expect(
      (
        await sql`select resource_id,confirmed_at from deployed_state where environment_id=${env} order by resource_id`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      { resource_id: "closing", confirmed_at: confirmedAt },
      { resource_id: "opening", confirmed_at: null },
    ]);

    const deploymentDefaults = {
      settle_from: null,
      settle_sweep_active: false,
      write_order_recorded: false,
      write_order_cycle: null,
      prechecked: false,
      precheck_due_at: null,
    };
    expect(
      (
        await sql`select version,error,settle_from,settle_sweep_active,write_order_recorded,
        write_order_cycle,prechecked,precheck_due_at from arm_deployment
        where environment_id=${env} order by version`.execute(db)
      ).rows,
    ).toEqual([
      { version: 1, error: null, ...deploymentDefaults },
      { version: 2, error: null, ...deploymentDefaults },
      { version: 3, error: "Not orderable.", ...deploymentDefaults },
    ]);
    const writeDefaults = {
      succeeded_at: null,
      legacy_settle: null,
      region: null,
      precheck_denied: false,
    };
    expect(
      (
        await sql`select version,id,status,dependencies,due_at,confirmed_at,
        succeeded_at,legacy_settle,region,precheck_denied from arm_resource_write
        where environment_id=${env} order by version`.execute(db)
      ).rows,
    ).toEqual([
      {
        version: 1,
        id: closer,
        status: "confirmed",
        dependencies: [],
        due_at: confirmedAt,
        confirmed_at: confirmedAt,
        ...writeDefaults,
      },
      {
        version: 2,
        id: opener,
        status: "pending",
        dependencies: [],
        due_at: dueAt,
        confirmed_at: null,
        ...writeDefaults,
      },
    ]);
    expect(await armWriteWaits(db, tenantId, env, 2, [opener])).toEqual([
      {
        writeId: opener,
        dependencyId: null,
        dependencyVersion: null,
        dependencyStatus: "confirmed",
        dependencyError: null,
        wait: "settle",
        seconds: 10,
        readyAt: dueAt,
        crossings: [],
      },
    ]);
    // A previous binary may still report a cycle during rollout. Its RETURNING
    // value is also the reason it submits to Audit.
    expect(
      (
        await sql`update arm_deployment set error=${cycle} where environment_id=${env} and version=1
        returning error,write_order_cycle`.execute(db)
      ).rows,
    ).toEqual([{ error: "Not orderable.", write_order_cycle: null }]);
    expect(
      (
        await sql`select error,write_order_cycle from arm_deployment
        where environment_id=${env} and version=1`.execute(db)
      ).rows,
    ).toEqual([{ error: "Not orderable.", write_order_cycle: null }]);
  } finally {
    await db.destroy();
    await root.schema.dropSchema(crossingSchema).cascade().execute();
  }
}, 15000);

async function expectIntactAudit(
  cookies: Record<string, string>,
  through: string,
) {
  const request = await app.inject({
    method: "POST",
    url: "/api/audit-log/verify",
    headers: { origin },
    cookies,
  });
  expect(request.statusCode).toBe(202);
  await verifyAuditIfDue(owner);
  const health = await app.inject({ url: "/api/health/audit-chain", cookies });
  expect(health.statusCode).toBe(200);
  expect(health.json()).toMatchObject({
    status: "intact",
    pending: false,
    through,
    checked: through,
    brokenId: null,
  });
}

it("publishes concurrent REST mutations in chain order, with matching JSON lines and filters", async () => {
  const stdout = vi.spyOn(process.stdout, "write");
  try {
    const actors = await Promise.all(
      Array.from({ length: 8 }, (_, i) => session(i)),
    );
    const changes = await Promise.all(actors.map((c) => prefs(c)));
    expect(changes.map((r) => r.statusCode)).toEqual(Array(8).fill(200));
    const admin = actors[0];
    if (!admin) throw Error("Missing fixture actor");
    expect((await history({})).statusCode).toBe(401);
    expect((await history(await session(20, false))).statusCode).toBe(403);
    const all = (await history(admin)).json<{ entries: AuditEntry[] }>();
    expect(all.entries).toHaveLength(18);
    expect(all.entries[0]).toMatchObject({
      kind: "denied",
      action: "signIn",
      actorId: "principal-20",
      result: "noAccess",
    });
    const entries = all.entries.toReversed();
    let previous: string | null = null;
    for (const [i, e] of entries.entries()) {
      expect(e.id).toBe(String(i + 1));
      expect(e.previousHash).toBe(previous);
      expect(e.scopes).toEqual(["instance"]);
      expect(e.timestamp).toBe(new Date(e.timestamp).toISOString());
      const bytes = JSON.stringify([
        "nsgfw-audit-v1",
        e.id,
        e.timestamp,
        e.tenantId,
        e.actorId,
        e.actor,
        e.kind,
        e.action,
        e.subject,
        e.reason,
        e.ticket,
        e.result,
        e.scopes,
        e.setId,
        e.previousHash,
      ]);
      previous = createHash("sha256").update(bytes).digest("hex");
      expect(e.hash).toBe(previous);
    }
    const output = stdout.mock.calls.map((c) => String(c[0])).join("");
    const lines = output
      .split("\n")
      .filter((l) => l.startsWith('{"id"'))
      .map((l) => JSON.parse(l) as AuditEntry);
    // The first sign-in was emitted on schema 011, before the stdout spy.
    expect(entries[0]?.actorId).toBe("principal-510");
    expect(lines).toEqual(entries.slice(1));
    for (const actor of actors)
      expect(output).not.toContain(actor["__Host-nsgfw-session"]);
    const search = (
      await history(admin, "?kind=settings&scope=instance&q=Operator%201")
    ).json<{ entries: AuditEntry[] }>();
    expect(search.entries).toMatchObject([
      {
        actorId: "principal-1",
        action: "setPreferences",
        reason: "en / dark",
        result: "success",
      },
    ]);
    expect(
      (
        await history(
          admin,
          "?from=2000-01-01T00:00:00Z&to=2001-01-01T00:00:00Z",
        )
      ).json<{ entries: AuditEntry[] }>().entries,
    ).toEqual([]);
    expect(
      (await history(admin, "?before=" + "2")).json<{ entries: AuditEntry[] }>()
        .entries,
    ).toEqual([entries[0]]);
    expect(
      (await history(admin, "?before=9999999999999999999")).statusCode,
    ).toBe(400);
    expect((await prefs(admin)).statusCode).toBe(200);
    expect(
      (await history(admin)).json<{ entries: AuditEntry[] }>().entries,
    ).toHaveLength(18);
    await expectIntactAudit(admin, "18");
  } finally {
    stdout.mockRestore();
  }
});
it("rejects runtime edits, owner credentials and unauditable domain writes", async () => {
  for (const command of [
    sql`update audit_entry set reason='changed'`,
    sql`delete from audit_entry`,
    sql`truncate audit_entry`,
  ]) {
    await expect(command.execute(writer)).rejects.toMatchObject({
      code: "42501",
    });
  }
  await expect(requireAuditRuntime(owner)).rejects.toThrow("non-owner");
  // SET ROLE can expose privileges that are not inherited at login.
  const indirect = sql.id("indirect_" + suffix);
  await sql`create role ${indirect}`.execute(root);
  try {
    await sql`grant ${indirect} to ${identifiers.role} with inherit false, set true`.execute(
      root,
    );
    await sql`grant update(hour) on bearer_denial to ${indirect}`.execute(
      owner,
    );
    await expect(requireAuditRuntime(writer)).rejects.toThrow("non-owner");
    await sql`revoke update(hour) on bearer_denial from ${indirect}`.execute(
      owner,
    );
    await sql`grant update(reason) on audit_entry to ${indirect}`.execute(
      owner,
    );
    await expect(requireAuditRuntime(writer)).rejects.toThrow("non-owner");
    await sql`revoke update(reason) on audit_entry from ${indirect}`.execute(
      owner,
    );
    await sql`grant delete on audit_stdout to ${indirect}`.execute(owner);
    await expect(requireAuditRuntime(writer)).rejects.toThrow("non-owner");
  } finally {
    await sql`revoke all on audit_entry, audit_stdout, bearer_denial from ${indirect}`.execute(
      owner,
    );
    await sql`drop role ${indirect}`.execute(root);
  }
  await requireAuditRuntime(writer);
  const admin = await session(200);
  const principalId = randomUUID();
  const assign = (role?: "viewer" | "editor") =>
    app.inject({
      url: "/api/access/assignments",
      method: role ? "PUT" : "DELETE",
      cookies: admin,
      headers: { origin },
      payload: {
        kind: "group",
        principalId,
        scope: "instance",
        ...(role && { role }),
      },
    });
  const assignments = async () => {
    const result = await app.inject({ url: "/api/access", cookies: admin });
    expect(result.statusCode).toBe(200);
    return result
      .json<{ assignments: { principalId: string; role: string }[] }>()
      .assignments.filter((a) => a.principalId === principalId);
  };
  await sql`revoke insert on audit_entry from ${identifiers.role}`.execute(
    owner,
  );
  try {
    expect((await prefs(admin)).statusCode).toBe(500);
    expect((await assign("viewer")).statusCode).toBe(500);
    expect(await assignments()).toEqual([]);
    expect(
      (await app.inject({ url: "/api/session", cookies: admin })).json(),
    ).toMatchObject({ preferences: { theme: "light" } });
  } finally {
    await sql`grant insert on audit_entry to ${identifiers.role}`.execute(
      owner,
    );
  }
  for (const role of [
    "viewer",
    "viewer",
    "editor",
    undefined,
    undefined,
  ] as const)
    expect((await assign(role)).statusCode).toBe(204);
  expect(await assignments()).toEqual([]);
  const events = (
    await history(admin, "?q=" + principalId + "&kind=access")
  ).json<{ entries: AuditEntry[] }>().entries;
  expect(events.map((e) => [e.action, e.reason])).toEqual([
    ["removeRole", "editor → unassigned (instance)"],
    ["assignRole", "viewer → editor (instance)"],
    ["assignRole", "unassigned → viewer (instance)"],
  ]);
  for (const event of events) {
    expect(event).toMatchObject({
      actorId: "principal-200",
      subject: "group " + principalId,
      scopes: ["instance"],
      result: "success",
    });
  }
  const latest = events[0];
  if (!latest) throw new Error("Missing Audit Entry for Role removal.");
  await expectIntactAudit(admin, latest.id);
});

it("recovers committed stdout entries when the delivery checkpoint was unavailable", async () => {
  const admin = await session(201);
  const prior = await writer
    .selectFrom("audit_stdout")
    .select("delivered")
    .executeTakeFirstOrThrow();
  await sql`revoke update(delivered) on audit_stdout from ${identifiers.role}`.execute(
    owner,
  );
  try {
    expect((await prefs(admin)).statusCode).toBe(200);
    expect(
      await writer
        .selectFrom("audit_stdout")
        .select("delivered")
        .executeTakeFirstOrThrow(),
    ).toEqual(prior);
  } finally {
    await sql`grant update(delivered) on audit_stdout to ${identifiers.role}`.execute(
      owner,
    );
  }
  const closed = new Writable({
    write(_chunk, _encoding, done) {
      done(new Error("Fixture output closed"));
    },
  });
  await expect(flushAuditStdout(writer, closed)).rejects.toThrow(
    "Fixture output closed",
  );
  expect(
    await writer
      .selectFrom("audit_stdout")
      .select("delivered")
      .executeTakeFirstOrThrow(),
  ).toEqual(prior);
  const spy = vi.spyOn(process.stdout, "write");
  try {
    await flushAuditStdout(writer);
    const entries = (
      await history(admin, "?q=principal-201&kind=settings")
    ).json<{ entries: AuditEntry[] }>();
    const line = spy.mock.calls
      .map((c) => String(c[0]))
      .join("")
      .trim();
    expect(JSON.parse(line)).toEqual(entries.entries[0]);
    expect(
      await writer
        .selectFrom("audit_stdout")
        .select("delivered")
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ delivered: entries.entries[0]?.id });
    spy.mockClear();
    await flushAuditStdout(writer);
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("records authenticated denials without granting access or exposing credentials", async () => {
  const guest = await session(350, false),
    admin = await session(351);
  expect((await prefs(guest)).statusCode).toBe(403);
  const entries = (await history(admin, "?q=principal-350&kind=denied")).json<{
    entries: AuditEntry[];
  }>().entries;
  expect(entries).toMatchObject([
    {
      action: "attemptMutation",
      subject: "PATCH /api/preferences",
      result: "HTTP 403",
      actorId: "principal-350",
    },
    { action: "signIn", result: "noAccess", actorId: "principal-350" },
  ]);
  expect(JSON.stringify(entries)).not.toContain(guest["__Host-nsgfw-session"]);
});

// A release run can supply a built previous checkout for the serving API during upgrade.
async function withRollingApi<T>(run: (server: typeof app) => Promise<T>) {
  const previousRoot = process.env.NSGFW_PREVIOUS_ROOT;
  if (!previousRoot) return run(app);
  const url = pathToFileURL(previousRoot + "/apps/server/dist/http.js").href;
  const dbUrl = pathToFileURL(previousRoot + "/packages/db/dist/index.js").href;
  const oldCode = (await import(
    /* @vite-ignore */ url
  )) as typeof import("../../../apps/server/src/http.js");
  const oldDbCode = (await import(
    /* @vite-ignore */ dbUrl
  )) as typeof import("@nsgfw/db");
  const oldDb = oldDbCode.openDatabase(scoped.href);
  const oldApi = await oldCode.buildAppServer(undefined, {
    paths,
    commitPrecheck: () => Promise.resolve(null),
    db: oldDb,
    origin,
    tenantId,
    accessContact: "",
    identityProvider: {
      authorizationUrl() {
        throw Error("Unused");
      },
      redeem() {
        throw Error("Unused");
      },
    },
  });
  try {
    return await run(oldApi);
  } finally {
    await oldApi.close();
    await oldDb.destroy();
  }
}

it("discards an unaudited schema-010 draft after upgrade with its original Rule Scopes", async () => {
  const cookies = await session(410);
  await sql`grant select,insert on change_set_preview to ${identifiers.role}`.execute(
    owner,
  );
  const denied = await app.inject({
    method: "PUT",
    url: "/api/change-sets/" + legacySet + "/co-editors/" + randomUUID(),
    headers: { origin },
    cookies,
    payload: { token: JSON.stringify([legacyToken, 0]) },
  });
  expect(denied.statusCode, denied.body).toBe(409);
  await withRollingApi(async (oldApi) => {
    const preview = await oldApi.inject({
      url: "/api/change-sets/current/preview",
      cookies,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      setId: legacySet,
      token: JSON.stringify([legacyToken, 0]),
    });
  });
  const response = await app.inject({
    method: "DELETE",
    url: "/api/change-sets/current",
    headers: { origin },
    cookies,
    payload: { token: JSON.stringify([legacyToken, 0]) },
  });
  expect(response.statusCode).toBe(204);
  const records = (await history(cookies, "?scope=zone:legacy-zone")).json<{
    entries: AuditEntry[];
  }>().entries;
  expect(
    records.filter((entry) => entry.action === "discardChangeSet"),
  ).toMatchObject([
    {
      action: "discardChangeSet",
      actorId: legacyOwner,
      setId: legacySet,
      result: "success",
      scopes: ["environment:old-env", "vnet:old-vnet", "zone:legacy-zone"],
    },
  ]);
});

async function grantPublication() {
  await sql`grant select on all tables in schema ${identifiers.schema} to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant insert on change_set,current_change_set,rule_operation,object_operation,zone_operation,
    change_set_preview,rule_base_version,rule_base_value,version_fact to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant update(end_version) on rule_base_value,version_fact to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant update(approval_level) on instance_commit_policy to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant insert on superseded_operation to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant insert,update on rebase_conflict to ${identifiers.role}`.execute(
    owner,
  );
  await sql`grant delete on rule_operation,object_operation,zone_operation,zone_pin_revision to ${identifiers.role}`.execute(
    owner,
  );
  await requireAuditRuntime(writer);
  await owner
    .updateTable("instance_commit_policy")
    .set({ approval_level: "none" })
    .execute();
}

it("makes Restore draft creation and publication atomic for the non-owner API, including retries", async () => {
  expect(
    (
      await sql<{ can_read: boolean; can_write: boolean }>`select
    has_table_privilege(current_user,'internal_space_operation','SELECT') as can_read,
    has_table_privilege(current_user,'internal_space_operation','INSERT') as can_write`.execute(
        writer,
      )
    ).rows,
  ).toEqual([{ can_read: true, can_write: true }]);
  await grantPublication();
  await owner
    .insertInto("rule_base_version")
    .values([{ number: 1 }, { number: 2 }])
    .execute();
  await owner
    .updateTable("rule_base_value")
    .set({ end_version: 1 })
    .where("kind", "=", "zone")
    .execute();
  await owner
    .insertInto("rule_base_value")
    .values({
      kind: "service",
      id: "history-service",
      first_version: 2,
      end_version: null,
      value: JSON.stringify({
        kind: "service",
        id: "history-service",
        name: "ICMP",
        protocol: "icmp",
      }),
    })
    .execute();
  const cookies = await session(511);
  const save = (url: string, payload: object) =>
    app.inject({ method: "POST", url, payload, cookies, headers: { origin } });
  const create = () =>
    save("/api/versions/1/restore", { head: 2, zoneIds: [] });
  async function expectRollback(work: () => Promise<{ statusCode: number }>) {
    await sql`revoke insert on audit_entry from ${identifiers.role}`.execute(
      owner,
    );
    try {
      expect((await work()).statusCode).toBe(500);
    } finally {
      await sql`grant insert on audit_entry to ${identifiers.role}`.execute(
        owner,
      );
    }
  }
  await expectRollback(create);
  expect(
    await owner
      .selectFrom("change_set")
      .select("id")
      .where("owner_id", "=", "principal-511")
      .execute(),
  ).toEqual([]);
  const created = await create();
  expect(created.statusCode).toBe(201);
  const { setId } = created.json<{ setId: string }>();
  const preview = async () =>
    (
      await app.inject({ url: "/api/change-sets/current/preview", cookies })
    ).json<{
      summary: { status: string } | null;
      revision: number;
      token: string;
    }>();
  await expect
    .poll(async () => (await preview()).summary?.status, { timeout: 10000 })
    .toBe("ready");
  const { revision, token } = await preview();
  const publish = (server = app) =>
    server.inject({
      url: "/api/versions",
      method: "POST",
      cookies,
      headers: { origin },
      payload: {
        setId,
        revision,
        token,
        description: "Restore service policy",
        ticket: "NET-80",
      },
    });
  // Both rolling publishers and workers must lock publication before appending
  // to the audit chain. Dispatch itself runs after the Version facts are written.
  await sql`create function assert_arm_lock_order() returns trigger language plpgsql as $$ begin
    if new.action='commit' and new.result='success' and not exists(select from pg_locks where pid=pg_backend_pid()
      and locktype='advisory' and granted and classid=1314080582 and objid=69) then
      raise exception 'Publication lock missing at audit append'; end if; return new;
    end $$`.execute(owner);
  await sql`create trigger check_publisher_locks before insert on audit_entry
    for each row execute function assert_arm_lock_order()`.execute(owner);
  await expectRollback(publish);
  expect(
    await owner
      .selectFrom("rule_base_version")
      .select("number")
      .where("number", "=", 3)
      .execute(),
  ).toEqual([]);
  const published = await withRollingApi((server) => publish(server));
  expect(published.statusCode, published.body).toBe(201);
  expect((await publish()).statusCode).toBe(200);
  const audited = (await history(cookies, "?q=principal-511"))
    .json<{ entries: AuditEntry[] }>()
    .entries.filter((e) => e.setId === setId);
  expect(audited).toMatchObject([
    {
      action: "commit",
      actor: "Operator 511",
      actorId: "principal-511",
      result: "success",
      reason: "Restore service policy",
      ticket: "NET-80",
      scopes: ["instance"],
    },
    {
      action: "restoreVersion",
      actor: "Operator 511",
      actorId: "principal-511",
      result: "success",
      subject: "V1 on V2",
      reason: "Selected Zone IDs []",
      scopes: ["instance"],
    },
  ]);
}, 20000);

it("publishes and replays a co-editor receipt under upgraded column grants after switchover", async () => {
  await grantPublication();
  await owner
    .updateTable("instance_commit_policy")
    .set({ sharing_enabled: true })
    .execute();
  const draftOwner = await session(512),
    editorId = randomUUID(),
    editor = await session(editorId);
  type User = typeof editor;
  async function list(cookies: User) {
    const r = await app.inject({ url: "/api/change-sets", cookies });
    expect(r.statusCode, r.body).toBe(200);
    return r.json<{ token: string; sets: { id: string }[] }>();
  }
  const change = (
    cookies: User,
    url: string,
    method: "POST" | "PUT",
    payload: object,
  ) => app.inject({ cookies, url, method, payload, headers: { origin } });
  expect(
    (
      await change(draftOwner, "/api/change-sets", "POST", {
        token: (await list(draftOwner)).token,
      })
    ).statusCode,
  ).toBe(204);
  const target = await list(draftOwner),
    setId = target.sets[0]?.id;
  if (!setId) throw Error("Missing draft");
  expect(
    (
      await change(
        draftOwner,
        "/api/change-sets/" + setId + "/co-editors/" + editorId,
        "PUT",
        { token: target.token },
      )
    ).statusCode,
  ).toBe(204);
  expect(
    (
      await change(editor, "/api/change-sets/" + setId + "/current", "PUT", {
        token: (await list(editor)).token,
      })
    ).statusCode,
  ).toBe(204);
  const edited = await change(editor, "/api/objects/addresses/shared", "PUT", {
    token: (await list(editor)).token,
    verb: "create",
    object: {
      id: "shared",
      name: "Shared",
      kind: "cidr",
      prefix: "192.0.2.0/24",
    },
  });
  expect(edited.statusCode, edited.body).toBe(200);
  const preview = async () =>
    (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: editor,
      })
    ).json<{
      token: string;
      revision: number;
      summary: { status: string } | null;
    }>();
  await expect
    .poll(async () => (await preview()).summary?.status, { timeout: 10000 })
    .toBe("ready");
  expect(
    (
      await change(
        draftOwner,
        "/api/change-sets/" + setId + "/details",
        "PUT",
        {
          token: (await list(draftOwner)).token,
          description: "Shared upgrade",
          ticket: "",
        },
      )
    ).statusCode,
  ).toBe(204);
  const { token, revision } = await preview();
  const commit = (user: User) =>
    change(user, "/api/versions", "POST", {
      token,
      revision,
      setId,
      description: "Shared upgrade",
    });
  const levelChange = await change(
    draftOwner,
    "/api/instance/approval",
    "PUT",
    { level: "four-eyes" },
  );
  expect(levelChange.statusCode, levelChange.body).toBe(204);
  const decision = async (user: User, decision: string) =>
    change(user, "/api/change-sets/" + setId + "/decision", "POST", {
      ...(decision === "approve" && {
        approvalKey: (
          await app.inject({
            url: "/api/change-sets/" + setId + "/previews/" + String(revision),
            cookies: user,
          })
        ).json<{ approvalKey?: string }>().approvalKey,
      }),
      decision,
      revision,
    });
  expect((await commit(editor)).statusCode).toBe(403);
  expect((await decision(editor, "submit")).statusCode).toBe(403);
  const submitted = await decision(draftOwner, "submit");
  expect(submitted.statusCode, submitted.body).toBe(204);
  expect((await decision(editor, "approve")).statusCode).toBe(403);
  const approved = await decision(draftOwner, "approve");
  expect(approved.statusCode, approved.body).toBe(204);
  expect((await decision(draftOwner, "withdraw")).statusCode).toBe(204);
  expect((await commit(editor)).statusCode).toBe(403);
  expect((await decision(draftOwner, "approve")).statusCode).toBe(204);
  expect((await commit(editor)).statusCode).toBe(201);
  expect((await commit(editor)).statusCode).toBe(200);
  expect((await commit(draftOwner)).statusCode).toBe(404);
}, 20000);

it("keeps a pre-migration Session usable and requires fresh sign-in for critical mutations", async () => {
  const cookies = { "__Host-nsgfw-session": oldSessionCookie };
  expect(
    (await app.inject({ url: "/api/session", cookies })).json(),
  ).toMatchObject({ status: "signed-in", freshUntil: null });
  expect(
    (
      await app.inject({
        url: "/api/access/assignments",
        method: "PUT",
        headers: { origin },
        cookies,
        payload: {
          scope: "instance",
          kind: "user",
          principalId: randomUUID(),
          role: "viewer",
        },
      })
    ).statusCode,
  ).toBe(428);
  expect(
    (
      await app.inject({
        url: "/api/instance/approval",
        method: "PUT",
        headers: { origin },
        cookies,
        payload: { level: "none" },
      })
    ).statusCode,
  ).toBe(428);
});

it("lets a Version publisher provisioned after migration 049 commit once the migration owner derives its grants", async () => {
  await grantPublication();
  // A custom publisher provisioned after the migration holds the Version
  // grants, but none of the grants 049 derives from them.
  await sql`revoke insert, delete on drift_adoption, terraform_commit_confirmation from ${identifiers.role}`.execute(
    owner,
  );
  const cookies = await session(513);
  const change = (url: string, method: "POST" | "PUT", payload: object) =>
    app.inject({ cookies, url, method, payload, headers: { origin } });
  const token = async () =>
    (await app.inject({ url: "/api/change-sets", cookies })).json<{
      token: string;
    }>().token;
  expect(
    (await change("/api/change-sets", "POST", { token: await token() }))
      .statusCode,
  ).toBe(204);
  const edited = await change("/api/objects/addresses/after-049", "PUT", {
    token: await token(),
    verb: "create",
    object: {
      id: "after-049",
      name: "After 049",
      kind: "cidr",
      prefix: "198.51.100.0/24",
    },
  });
  expect(edited.statusCode, edited.body).toBe(200);
  const preview = async () =>
    (
      await app.inject({ url: "/api/change-sets/current/preview", cookies })
    ).json<{
      setId: string;
      token: string;
      revision: number;
      summary: { status: string } | null;
    }>();
  await expect
    .poll(async () => (await preview()).summary?.status, { timeout: 10000 })
    .toBe("ready");
  const { setId, revision, token: editToken } = await preview();
  const commit = () =>
    change("/api/versions", "POST", {
      setId,
      revision,
      token: editToken,
      description: "After 049",
    });
  expect((await commit()).statusCode).toBe(500);
  await sql`select grant_terraform_drift_console_roles()`.execute(owner);
  const committed = await commit();
  expect(committed.statusCode, committed.body).toBe(201);
}, 20000);

it("derives the 049 grants from column grants and from the Overwrite grant of a role that writes ARM resources", async () => {
  const name = "combined_" + suffix;
  const combined = sql.id(name);
  await sql`create role ${combined}`.execute(root);
  try {
    await sql`grant select(due_at), insert(due_at), update(due_at) on scheduled_commit to ${combined}`.execute(
      owner,
    );
    await sql`grant select(reason), insert(reason) on scheduled_commit_notice to ${combined}`.execute(
      owner,
    );
    await sql`grant select(resource_id), insert(resource_id) on recovery_difference_decision to ${combined}`.execute(
      owner,
    );
    // 031 gave a role that writes ARM resources no recovery_adopted_field.
    await sql`grant update on arm_resource_write to ${combined}`.execute(owner);
    await sql`grant insert(environment_id) on drift_overwrite to ${combined}`.execute(
      owner,
    );
    await sql`select grant_terraform_drift_console_roles()`.execute(owner);
    const { rows } = await sql<{
      tbl: string;
      col: string | null;
      priv: string;
      held: boolean;
    }>`select tbl,col,priv,case when col is null then has_table_privilege(${name},tbl,priv)
        else has_column_privilege(${name},tbl,col,priv) end as held
      from (values ('scheduled_commit','terraform_confirmations','SELECT'),
        ('scheduled_commit','terraform_confirmations','INSERT'),
        ('scheduled_commit','terraform_confirmations','UPDATE'),
        ('scheduled_commit_notice','detail','SELECT'),
        ('scheduled_commit_notice','detail','INSERT'),
        ('scheduled_commit_notice','detail','UPDATE'),
        ('recovery_difference_decision','confirmed','SELECT'),
        ('recovery_difference_decision','confirmed','INSERT'),
        ('recovery_difference_decision','confirmed','UPDATE'),
        ('drift_adoption',null,'SELECT'),
        ('drift_adoption',null,'INSERT'),
        ('rule_operation',null,'SELECT'),
        ('object_operation',null,'SELECT')) as needed(tbl,col,priv)`.execute(
      owner,
    );
    expect(rows.filter((row) => !row.held)).toEqual([
      expect.objectContaining({
        tbl: "scheduled_commit_notice",
        col: "detail",
        priv: "UPDATE",
      }),
    ]);
  } finally {
    await sql`revoke all on scheduled_commit, scheduled_commit_notice, recovery_difference_decision,
      arm_resource_write, drift_overwrite, drift_adoption, rule_operation, object_operation from ${combined}`.execute(
      owner,
    );
    await sql`drop role ${combined}`.execute(root);
  }
});

// The writer hashes the JS value, the verifier the value
// PostgreSQL returns. A submit through the REST API must store an entry whose
// hash the verifier recomputes from the stored row.
async function submitDraft(
  n: number,
  setIdCase: (id: string) => string,
  comment?: string,
  expected = 204,
) {
  await grantPublication();
  const user = await session(n);
  const list = async () =>
    (await app.inject({ url: "/api/change-sets", cookies: user })).json<{
      token: string;
      sets: { id: string }[];
    }>();
  const change = (url: string, method: "POST" | "PUT", payload: object) =>
    app.inject({ cookies: user, url, method, payload, headers: { origin } });
  expect(
    (await change("/api/change-sets", "POST", { token: (await list()).token }))
      .statusCode,
  ).toBe(204);
  const setId = (await list()).sets[0]?.id;
  if (!setId) throw Error("Missing draft");
  const object = "case" + String(n);
  const edited = await change("/api/objects/addresses/" + object, "PUT", {
    token: (await list()).token,
    verb: "create",
    object: { id: object, name: object, kind: "cidr", prefix: "192.0.2.0/24" },
  });
  expect(edited.statusCode, edited.body).toBe(200);
  const preview = async () =>
    (
      await app.inject({
        url: "/api/change-sets/current/preview",
        cookies: user,
      })
    ).json<{ revision: number; summary: { status: string } | null }>();
  await expect
    .poll(async () => (await preview()).summary?.status, { timeout: 10000 })
    .toBe("ready");
  expect(
    (
      await change("/api/change-sets/" + setId + "/details", "PUT", {
        token: (await list()).token,
        description: "Audit hash round trip",
        ticket: "",
      })
    ).statusCode,
  ).toBe(204);
  const { revision } = await preview();
  const submitted = await change(
    "/api/change-sets/" + setId + "/decision",
    "POST",
    { decision: "submit", revision, ...(comment && { comment }) },
  );
  expect(submitted.statusCode, submitted.body).toBe(expected);
  if (expected !== 204) return undefined;
  let action = "submit";
  if (setIdCase(setId) !== setId) {
    // An approver rejects through the same route with the ID in upper case.
    await owner
      .updateTable("instance_commit_policy")
      .set({ approval_level: "approver" })
      .execute();
    const rejected = await change(
      "/api/change-sets/" + setIdCase(setId) + "/decision",
      "POST",
      { decision: "reject", revision, comment: "not now" },
    );
    expect(rejected.statusCode, rejected.body).toBe(204);
    action = "reject";
  }
  return owner
    .selectFrom("audit_entry")
    .selectAll()
    .where("action", "=", action)
    .where("actorId", "=", "principal-" + String(n))
    .executeTakeFirstOrThrow();
}

it("stores a verifiable entry when the Change set ID in the URL is upper case", async () => {
  const row = await submitDraft(931, (id) => id.toUpperCase());
  if (!row) throw Error("Missing audit entry");
  expect(row.setId).toBe(row.subject.toLowerCase());
  expect(row.hash).toBe(
    auditHash({ ...row, timestamp: row.timestamp.toISOString() }),
  );
}, 30000);

it("refuses a review comment with a lone surrogate before it reaches the audit log", async () => {
  // JSON "\ud800" in the request body parses to a lone UTF-16 surrogate.
  // The API refuses it (400); audit-hash-roundtrip.db.test.ts covers the
  // writer for such text from other callers.
  expect(
    await submitDraft(932, (id) => id, "looks fine " + "\uD800", 400),
  ).toBeUndefined();
  expect(
    await owner
      .selectFrom("audit_entry")
      .select("id")
      .where("action", "=", "submit")
      .where("actorId", "=", "principal-932")
      .execute(),
  ).toEqual([]);
}, 30000);
