import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { sql } from "kysely";
import { splitRoleGrants } from "../../../scripts/split-role-grants.ts";
import {
  address,
  allowCommit,
  db,
  edit,
  envId,
  post,
  restartServer,
  root,
  schema,
  session,
  subscriptionId,
  tenantId,
  app,
} from "./publication-fixture.js";
import {
  openDatabase,
  refreshServiceTagCatalog,
  runArmDeployment,
  type ArmWrite,
} from "@nsgfw/db";

// The grants infra/compose/grants.sh applies after every migrate: the split
// serving script without co-editor invitations for the worker, then
// grant-audit-runtime.sql and grant-drift-runtime.sql once per login with the
// flags grants.sh passes (api: defaults, worker: audit_worker, drift_worker,
// bearer_api=false). The psql conditionals are resolved for the current schema.
function auditAndDrift(role: string, worker: boolean) {
  const r = `"${role}"`;
  return [
    `revoke all on audit_entry, audit_stdout from public, ${r};`,
    `revoke all on audit_verification from public, ${r};`,
    `grant select, update(request_id) on audit_verification to ${r};`,
    worker
      ? `grant update(checked_at, through_id, checked, broken_id, recovery_id, anchor_id, anchor_hash) on audit_verification to ${r};`
      : "",
    `revoke all on bearer_denial, bearer_membership from public, ${r};`,
    `grant select, delete on bearer_denial to ${r};`,
    worker
      ? `grant select,update(refresh_until) on bearer_membership to ${r};`
      : `grant insert, update(attempts) on bearer_denial to ${r};
         grant select, insert(tenant_id,object_id,refresh_until), update(groups,checked_at,refresh_until) on bearer_membership to ${r};`,
    `grant select, insert on audit_entry to ${r};`,
    `grant select, update(delivered) on audit_stdout to ${r};`,
    `grant execute on function audit_runtime_is_safe(name) to ${r};`,
    `grant execute on function audit_bearer_runtime_is_safe(name,boolean) to ${r};`,
    `revoke all on drift_check, resource_drift from public, ${r};`,
    `revoke all on drift_overwrite from public, ${r};`,
    `grant select(id,environment_id,resource_id,automatic,requested_at,actor_name,version,consumed,scopes), insert(environment_id,version,resource_id,baseline,differences,scopes,actor_name,actor,recovery_confirmed,automatic,replaces) on drift_overwrite to ${r};`,
    `grant insert(members) on drift_overwrite to ${r};`,
    `grant select on drift_check, resource_drift to ${r};`,
    `revoke all on security_layer_read from public, ${r};`,
    `grant select on security_layer_read to ${r};`,
    `revoke all on terraform_contract_check, terraform_contract_file from public, ${r};`,
    `revoke all on terraform_overwrite from public, ${r};`,
    `grant select on terraform_contract_check, terraform_contract_file to ${r};`,
    `grant select, insert(environment_id,version,root,path,reviewed,findings,scopes,actor_name,actor) on terraform_overwrite to ${r};`,
    worker
      ? `grant select, update(consumed) on drift_overwrite to ${r};
         grant insert, update on drift_check to ${r};
         grant insert, update, delete on resource_drift to ${r};
         grant update(confirmed_at) on deployed_state to ${r};
         grant insert, update, delete on security_layer_read to ${r};
         grant insert, update, delete on terraform_contract_check, terraform_contract_file to ${r};
         grant update(consumed,position,error,import_position) on terraform_overwrite to ${r};`
      : "",
  ].join("\n");
}

async function composeRoles() {
  const suffix = randomUUID().replaceAll("-", "");
  const api = "api_" + suffix,
    worker = "runtime_" + suffix;
  await sql.raw(await splitRoleGrants(api, worker, true)).execute(db);
  await sql
    .raw(
      `grant usage on schema ${schema} to "${api}","${worker}";` +
        auditAndDrift(api, false) +
        auditAndDrift(worker, true),
    )
    .execute(db);
  const connect = (role: string) => {
    const url = new URL(address.href);
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + role,
    );
    return openDatabase(url.href);
  };
  const apiDb = connect(api),
    workerDb = connect(worker);
  onTestFinished(async () => {
    await apiDb.destroy();
    await workerDb.destroy();
    await sql
      .raw(
        `drop owned by "${api}","${worker}"; drop role "${api}","${worker}";`,
      )
      .execute(root);
  });
  return { api, worker, apiDb, workerDb };
}

it("lets the split worker login refresh the regional service tag catalog", async () => {
  const { workerDb } = await composeRoles();
  const azure = {
    regions: vi.fn(() => Promise.resolve(["westeurope"])),
    tags: vi.fn(() =>
      Promise.resolve([
        { name: "Storage.WestEurope", prefixes: ["192.0.2.0/24"] },
      ]),
    ),
  };
  // The worker job swallows the per-region error and reports the region as unavailable.
  await expect(
    refreshServiceTagCatalog(
      workerDb,
      [subscriptionId],
      azure,
      new Date(),
      true,
      tenantId,
    ),
  ).resolves.toBeUndefined();
  expect(
    (
      await db
        .selectFrom("service_tag_catalog")
        .select(["region", "names"])
        .execute()
    ).map((row) => ({ region: row.region, names: row.names })),
  ).toEqual([{ region: "westeurope", names: ["Storage.WestEurope"] }]);
}, 60000);

it("commits through the split API login and deploys through the split worker login", async () => {
  const { apiDb, workerDb } = await composeRoles();
  await restartServer("app", { db: apiDb });
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "split-roles", "Split roles", "create");
  const published = await post(app, owner, draft);
  expect(published.statusCode, published.body).toBe(201);
  const { number } = published.json<{ number: number }>();
  const sent: string[] = [];
  const write = vi.fn(
    async (
      step: ArmWrite,
      start: (region?: string | null) => Promise<unknown>,
      succeeded: () => Promise<void>,
    ) => {
      await start();
      sent.push(step.resource_id);
      await succeeded();
      return { status: "confirmed" as const };
    },
  );
  await runArmDeployment(
    workerDb,
    tenantId,
    envId,
    write,
    () => Promise.resolve({ status: "confirmed" }),
    () => Promise.resolve(null),
  );
  const job = await sql<{
    status: string;
    error: string | null;
  }>`select status,error from arm_deployment where environment_id=${envId} and version=${number}`.execute(
    db,
  );
  expect(job.rows).toEqual([{ status: "deployed", error: null }]);
  expect(sent.length).toBeGreaterThan(0);
}, 60000);
