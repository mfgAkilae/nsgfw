import { sql, type Kysely } from "kysely";
import { isDeepStrictEqual } from "node:util";
import { defaultWarningSettings } from "@nsgfw/engine";
import { instanceSettingsInput, type InstanceSettings } from "@nsgfw/model";
import { hasRole, scopePath, type AccessGrant } from "@nsgfw/model/access";
import type { EnvironmentSettings } from "@nsgfw/model/environments";
import {
  scopeNodes,
  lockAccess,
  sessionGrants,
  type AccessActor,
} from "./access.js";
import { AlertChannelBusy, lockAlertChannel } from "./alert-delivery.js";
import { auditTransaction } from "./audit-log.js";
import type { Database } from "./index.js";
type Db = Kysely<Database>;
type Patch<T> = { [K in keyof T]?: T[K] | undefined };
type Actor = AccessActor & { name: string };

export async function instanceSettings<T extends string | undefined>(
  db: Db,
  tenant: string,
  accessContact: T,
): Promise<
  Omit<InstanceSettings, "accessContact"> & { accessContact: string | T }
> {
  const { rows } = await sql<{
    overrides: unknown;
  }>`select overrides from instance_settings where tenant_id=${tenant}`.execute(
    db,
  );
  const o = instanceSettingsInput.partial().parse(rows[0]?.overrides ?? {});
  return {
    accessContact: o.accessContact ?? accessContact,
    settleSeconds: o.settleSeconds ?? 10,
    privateEndpointSettleSeconds: o.privateEndpointSettleSeconds ?? 30,
    managementPorts:
      o.managementPorts ?? defaultWarningSettings.managementPorts,
    fanOutThreshold:
      o.fanOutThreshold ?? defaultWarningSettings.fanOutThreshold,
    alertChannel: o.alertChannel ?? null,
  };
}

export async function updateInstanceSettings(
  db: Db,
  tenant: string,
  actor: Actor,
  contact: string,
  patch: Patch<InstanceSettings>,
) {
  try {
    return await writeInstanceSettings(db, tenant, actor, contact, patch);
  } catch (error) {
    if (error instanceof AlertChannelBusy) return 409;
    throw error;
  }
}

function writeInstanceSettings(
  db: Db,
  tenant: string,
  actor: Actor,
  contact: string,
  patch: Patch<InstanceSettings>,
) {
  return auditTransaction(db, async (trx, record) => {
    // Wait before the exclusive access lock, which sign-ins and reads share.
    if ("alertChannel" in patch) await lockAlertChannel(trx);
    await lockAccess(trx, true);
    if (
      !hasRole(
        await sessionGrants(trx, tenant, actor, "alertChannel" in patch),
        "admin",
        ["instance"],
      )
    )
      return 403;
    const current = await instanceSettings(trx, tenant, contact);
    const changed = Object.keys(patch).filter(
      (k) =>
        !isDeepStrictEqual(
          current[k as keyof InstanceSettings],
          patch[k as keyof InstanceSettings],
        ),
    );
    if (!changed.length) return 204;
    await sql`insert into instance_settings(tenant_id,overrides) values(${tenant},${JSON.stringify(patch)}::jsonb)
      on conflict (tenant_id) do update set overrides=instance_settings.overrides || excluded.overrides`.execute(
      trx,
    );
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "settings",
      action: "setInstanceSettings",
      subject: "Instance",
      reason: changed.join(", "),
      result: "success",
      scopes: ["instance"],
    });
    return 204;
  });
}

export function updateEnvironmentSettings(
  db: Db,
  tenant: string,
  actor: Actor,
  id: string,
  patch: Patch<EnvironmentSettings>,
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx, true);
    const scope = "environment:" + id;
    if (
      !hasRole(await sessionGrants(trx, tenant, actor), "admin", [
        "instance",
        scope,
      ])
    )
      return 403;
    const env = await trx
      .selectFrom("environment")
      .selectAll()
      .where("id", "=", id)
      .where("tenant_id", "=", tenant)
      .forUpdate()
      .executeTakeFirst();
    if (!env) return 404;
    const fields = {
      nsg_pattern: patch.nsgPattern,
      resource_group_pattern: patch.resourceGroupPattern,
      drift_poll_minutes: patch.driftPollMinutes,
      flush_connection: patch.flushConnection,
      automatic_overwrite: patch.automaticOverwrite,
      hits_window_days: patch.hitsWindowDays,
    };
    const changed = (Object.keys(fields) as (keyof typeof fields)[]).filter(
      (k) => fields[k] !== undefined && fields[k] !== env[k],
    );
    if (!changed.length) return 204;
    await trx
      .updateTable("environment")
      .set({ ...fields, revision: sql<number>`revision+1` })
      .where("id", "=", id)
      .execute();
    if (
      changed.includes("nsg_pattern") ||
      changed.includes("resource_group_pattern")
    )
      await trx
        .updateTable("network_observation")
        .set({ complete: false, next_read_at: sql<Date>`now()` })
        .where("environment_id", "=", id)
        .execute();
    const flushOnly = changed.length === 1 && changed[0] === "flush_connection";
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "settings",
      action: flushOnly ? "setFlushConnection" : "setEnvironmentSettings",
      subject: env.name + " [" + env.id + "]",
      reason: flushOnly
        ? (patch.flushConnection ? "Enable" : "Disable") + " flushConnection"
        : changed.join(", "),
      result: "success",
      scopes: [scope],
    });
    return 204;
  });
}

export async function approvalChosen(db: Db, tenant: string) {
  const { rows } = await sql<{
    chosen: boolean;
  }>`select exists(select from instance_approval_event where tenant_id=${tenant}) as chosen`.execute(
    db,
  );
  return rows[0]?.chosen ?? false;
}

export async function setupStatus(db: Db, tenant: string, actor: string) {
  const { rows } = await sql<{
    bootstrap: boolean;
    environment: boolean;
    permissions: boolean;
    approval: boolean;
    alert: boolean;
    overwrite: boolean;
    assignments: boolean;
    zones: boolean;
    hidden: boolean;
  }>`with env as (select * from environment where tenant_id=${tenant}),
    settings as (select * from instance_settings where tenant_id=${tenant})
    select exists(select from settings where bootstrap_seen) as bootstrap,
    exists(select from env) as environment,
    exists(select from env) and not exists(select from env e where e.inventory <> 'verified'
      or not exists(select from permission_check p where p.environment_id=e.id and p.role='Reader')
      or not exists(select from permission_check p where p.environment_id=e.id and p.role='Writer')
      or exists(select from permission_check p where p.environment_id=e.id and (cardinality(p.missing)>0 or cardinality(p.unverified)>0))) as permissions,
    exists(select from instance_approval_event where tenant_id=${tenant}) as approval,
    exists(select from settings where overrides->'alertChannel' <> 'null'::jsonb) as alert,
    exists(select from env where automatic_overwrite) as overwrite,
    exists(select from scope_assignment a where tenant_id=${tenant} and (scope='instance' or exists(select from access_scope s where s.tenant_id=a.tenant_id and s.key=a.scope))) as assignments,
    exists(select from rule_base_value v join env on env.id::text=v.value->>'environmentId' where v.kind='zone' and v.end_version is null) as zones,
    coalesce((select setup_hidden from user_preferences where tenant_id=${tenant} and object_id=${actor}),false) as hidden`.execute(
    db,
  );
  const status = rows[0];
  if (!status) throw new Error("Missing Setup result");
  return status;
}

export async function hideSetup(
  db: Db,
  tenant: string,
  actor: Actor,
  hidden: boolean,
) {
  return db.transaction().execute(async (trx) => {
    await lockAccess(trx);
    if (
      !hasRole(await sessionGrants(trx, tenant, actor), "admin", ["instance"])
    )
      return 403;
    await sql`update user_preferences set setup_hidden=${hidden} where tenant_id=${tenant} and object_id=${actor.id}`.execute(
      trx,
    );
    return 204;
  });
}

export async function permissionHealth(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  const rows = await db
    .selectFrom("environment as e")
    .leftJoin("permission_check as p", "p.environment_id", "e.id")
    .select([
      "e.id",
      "e.name",
      "e.inventory",
      "e.checked_at as checkedAt",
      "p.scope",
      "p.role",
      "p.missing",
      "p.unverified",
    ])
    .where("e.tenant_id", "=", tenant)
    .where((eb) =>
      eb.or([
        eb("e.inventory", "!=", "verified"),
        sql<boolean>`cardinality(p.missing)>0 or cardinality(p.unverified)>0`,
      ]),
    )
    .orderBy("e.name")
    .orderBy("p.scope")
    .orderBy("p.role")
    .execute();
  if (!rows.length) return [];
  const nodes = await scopeNodes(db, tenant);
  const instance = hasRole(grants, "viewer", ["instance"]);
  const visible = new Set(grants.flatMap((g) => scopePath(nodes, g.scope)));
  const zonesByScope = new Map<string, { id: string; name: string }[]>();
  for (const node of nodes.values()) {
    if (node.kind !== "zone") continue;
    const path = scopePath(nodes, node.key);
    if (!hasRole(grants, "viewer", path)) continue;
    const environment = path.find((scope) => scope.startsWith("environment:"));
    const subscription = path.find((scope) =>
      scope.startsWith("subscription:"),
    );
    if (!environment || !subscription) continue;
    const zone = { id: node.key.slice("zone:".length), name: node.name };
    for (const key of [environment, environment + "/" + subscription]) {
      const zones = zonesByScope.get(key) ?? [];
      zones.push(zone);
      zonesByScope.set(key, zones);
    }
  }
  return rows.flatMap((row) => {
    const env = "environment:" + row.id;
    const subscription = row.scope
      ?.toLowerCase()
      .match(/^\/subscriptions\/([^/]+)/)?.[1];
    const affected = subscription ? "subscription:" + subscription : env;
    const visibleInEnvironment =
      visible.has(env) &&
      (!subscription ||
        (nodes.get(affected)?.parent === env && visible.has(affected)));
    if (!instance && !hasRole(grants, "viewer", [env]) && !visibleInEnvironment)
      return [];
    const key = subscription ? env + "/" + affected : env;
    return [{ ...row, zones: zonesByScope.get(key) ?? [] }];
  });
}
