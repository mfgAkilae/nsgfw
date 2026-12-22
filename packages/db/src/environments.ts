import { isDeepStrictEqual } from "node:util";
import { sql, type Generated, type Kysely, type JSONColumnType } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";
import {
  storedTerraformSettings,
  type Environment,
  type EnvironmentScope,
  type PermissionCheck,
  type RoleCheck,
  type TerraformSettings,
} from "@nsgfw/model/environments";
import { auditTransaction } from "./audit-log.js";
import type { Database } from "./index.js";
import { hasRole } from "@nsgfw/model/access";
import { lockAccess, sessionGrants, type AccessActor } from "./access.js";

export interface TerraformBootstrapReceipt {
  number: number;
  url: string;
  headSha: string;
  state: string;
}

export interface TerraformBootstrapState {
  completed: string[];
  /** The last bootstrap pull request, merged without these files of nsgfw or
   * with another Data contract. */
  rejected?: { number: number; url: string; files: string[] };
  intent?: {
    repository: Pick<
      TerraformSettings,
      "provider" | "owner" | "project" | "name" | "baseBranch"
    >;
    subscriptions: string[];
    pathPattern: string;
    branch: string;
    files: Record<string, string>;
    /** The empty Data contracts that a rejected bootstrap left, with their
     * bytes. Only these are written over. */
    replaces?: Record<string, string>;
    /** Hash of each Data contract that the bootstrap commit holds: the
     * written one, or one that the base branch already had. Absent in an
     * intent of an earlier version. */
    contracts?: Record<string, string>;
  };
}

export interface EnvironmentTables {
  environment: {
    id: string;
    tenant_id: string;
    name: string;
    scope: JSONColumnType<EnvironmentScope>;
    deployment_mode: Environment["deploymentMode"];
    asg_pattern: Generated<string>;
    terraform_settings: JSONColumnType<
      TerraformSettings | null,
      string | TerraformSettings | null | undefined,
      string | null
    >;
    repository_allows_auto_merge: Generated<boolean | null>;
    terraform_bootstrap_pr: JSONColumnType<
      TerraformBootstrapReceipt | null,
      string | TerraformBootstrapReceipt | null | undefined,
      string | null
    >;
    terraform_bootstrapped: Generated<boolean>;
    terraform_bootstrap_state: JSONColumnType<
      TerraformBootstrapState | null,
      string | TerraformBootstrapState | null | undefined,
      string | null
    >;
    nsg_pattern: string;
    resource_group_pattern: string;
    inventory: PermissionCheck["inventory"];
    checked_at: Date;
    next_check_at: Date;
    flush_connection: Generated<boolean>;
    automatic_overwrite: Generated<boolean>;
    drift_poll_minutes: Generated<number>;
    hits_window_days: Generated<number>;
    revision: Generated<number>;
  };
  environment_member: { resource: string; environment_id: string };
  permission_check: Omit<RoleCheck, "role"> & {
    role: "Reader" | "Writer";
    environment_id: string;
    asg_writer: JSONColumnType<
      Pick<RoleCheck, "missing" | "unverified"> | null,
      string | undefined,
      string | null
    >;
  };
}
export async function environmentCatalog(
  db: Kysely<Database>,
  tenantId: string,
  environmentId?: string,
) {
  let query = db.selectFrom("environment").where("tenant_id", "=", tenantId);
  if (environmentId !== undefined)
    query = query.where("id", "=", environmentId);
  const rows = await query
    .selectAll()
    .select((eb) => [
      jsonArrayFrom(
        eb
          .selectFrom("environment_member")
          .select("resource")
          .whereRef("environment_id", "=", "environment.id")
          .orderBy("resource"),
      ).as("members"),
      jsonArrayFrom(
        eb
          .selectFrom("permission_check")
          .select([
            "permission_check.scope",
            "role",
            "missing",
            "unverified",
            "asg_writer",
          ])
          .whereRef("environment_id", "=", "environment.id")
          .orderBy("scope")
          .orderBy("role"),
      ).as("roles"),
    ])
    .orderBy("id")
    .execute();
  return rows.map((row) => {
    const members = row.members.map((m) => m.resource);
    const environment: Environment = {
      id: row.id,
      name: row.name,
      scope: row.scope,
      deploymentMode: row.deployment_mode,
      asgPattern: row.asg_pattern,
      ...(row.terraform_bootstrap_pr && {
        terraformBootstrap: {
          ...row.terraform_bootstrap_pr,
          ...(row.terraform_bootstrap_state?.rejected && {
            rejected: row.terraform_bootstrap_state.rejected,
          }),
        },
      }),
      ...(row.terraform_settings && { terraform: row.terraform_settings }),
      ...(row.repository_allows_auto_merge !== null && {
        repositoryAllowsAutoMerge: row.repository_allows_auto_merge,
      }),
      nsgPattern: row.nsg_pattern,
      resourceGroupPattern: row.resource_group_pattern,
      driftPollMinutes: row.drift_poll_minutes,
      hitsWindowDays: row.hits_window_days,
      automaticOverwrite: row.automatic_overwrite,
      flushConnection: row.flush_connection,
      subscriptionIds: members
        .filter((m) => m.startsWith("/subscriptions/"))
        .map((m) => m.slice("/subscriptions/".length)),
      check: {
        checkedAt: row.checked_at.toISOString(),
        inventory: row.inventory,
        roles: row.roles
          .flatMap(({ asg_writer, ...role }): RoleCheck[] =>
            asg_writer
              ? [role, { scope: role.scope, role: "ASG Writer", ...asg_writer }]
              : [role],
          )
          .sort(
            (a, b) =>
              a.scope.localeCompare(b.scope) || a.role.localeCompare(b.role),
          ),
      },
    };
    return { environment, members, revision: row.revision };
  });
}
/** Migration 045 leaves Azure DevOps onboarding to the migration owner. */
export async function azureDevOpsEnabled(db: Kysely<Database>) {
  const {
    rows: [row],
  } = await sql<{
    enabled: boolean;
  }>`select azure_devops_enabled() as enabled`.execute(db);
  return row?.enabled === true;
}

export function duePermissionTenants(db: Kysely<Database>) {
  return db
    .selectFrom("environment")
    .select("tenant_id")
    .distinct()
    .where("next_check_at", "<=", sql<Date>`now()`)
    .execute();
}
export interface EnvironmentObservation {
  environment: Environment;
  members: string[] | null;
}
// Azure I/O happens before this transaction. Serialize catalog writers and reject a stale observation.
export async function saveObservations(
  db: Kysely<Database>,
  tenantId: string,
  previous: Awaited<ReturnType<typeof environmentCatalog>>,
  updates: EnvironmentObservation[],
  actor?: AccessActor & { name: string },
) {
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx, true);
    if (
      actor &&
      !hasRole(await sessionGrants(trx, tenantId, actor), "admin", ["instance"])
    )
      return "forbidden" as const;
    const current = await trx
      .selectFrom("environment")
      .select(["id", "revision", "checked_at"])
      .where("tenant_id", "=", tenantId)
      .orderBy("id")
      .execute();
    if (
      current.length !== previous.length ||
      current.some(
        (row, i) =>
          row.id !== previous[i]?.environment.id ||
          row.revision !== previous[i].revision ||
          // A check with an unchanged result keeps the revision.
          row.checked_at.toISOString() !==
            previous[i].environment.check.checkedAt,
      )
    )
      return false;
    const replaced = updates
      .filter((u) => u.members !== null)
      .map((u) => u.environment.id);
    if (replaced.length)
      await trx
        .deleteFrom("environment_member")
        .where("environment_id", "in", replaced)
        .execute();
    for (const { environment: env, members } of updates) {
      const prior = previous.find((row) => row.environment.id === env.id);
      const oldMembers = new Set(prior?.members);
      const scopes = ["environment:" + env.id];
      if (!prior && actor)
        record({
          tenantId,
          actorId: actor.id,
          actor: actor.name,
          kind: "settings",
          action: "onboardEnvironment",
          subject: env.name + " [" + env.id + "]",
          reason: "Added an Environment to the Instance",
          result: "success",
          scopes,
        });
      const inventoryChanged =
        prior &&
        ((members &&
          (members.length !== oldMembers.size ||
            members.some((m) => !oldMembers.has(m)))) ||
          env.check.inventory !== prior.environment.check.inventory);
      const changed =
        inventoryChanged ||
        !isDeepStrictEqual(
          prior?.environment.check.roles,
          [...env.check.roles].sort(
            (a, b) =>
              a.scope.localeCompare(b.scope) || a.role.localeCompare(b.role),
          ),
        );
      if (prior && changed) {
        record({
          tenantId,
          actorId: "nsgfw",
          actor: "nsgfw",
          kind: "automatic",
          action: "environmentCheck",
          subject: env.name + " [" + env.id + "]",
          reason: "Scheduled Environment membership and permission check",
          result: env.check.inventory,
          scopes,
        });
      }
      if (inventoryChanged)
        await trx
          .updateTable("network_observation")
          .set({ complete: false, next_read_at: sql<Date>`now()` })
          .where("environment_id", "=", env.id)
          .execute();
      // A failed read may pass in minutes. Each check reads every Environment
      // of the tenant, so the delay doubles while the result stays the same.
      const failed =
        env.check.inventory === "unreadable" ||
        (env.check.inventory === "verified" &&
          env.check.roles.some((r) => r.unverified.length));
      const retry = sql<Date>`now() + interval '5 minutes'`;
      const daily = sql<Date>`now() + interval '24 hours'`;
      const result = {
        inventory: env.check.inventory,
        checked_at: new Date(env.check.checkedAt),
        next_check_at: failed ? retry : daily,
      };
      await trx
        .insertInto("environment")
        .values({
          id: env.id,
          tenant_id: tenantId,
          name: env.name,
          scope: JSON.stringify(env.scope),
          deployment_mode: env.deploymentMode,
          asg_pattern: env.asgPattern,
          terraform_settings: env.terraform
            ? JSON.stringify(storedTerraformSettings(env.terraform))
            : null,
          repository_allows_auto_merge: env.repositoryAllowsAutoMerge ?? null,
          nsg_pattern: env.nsgPattern,
          flush_connection: env.flushConnection ?? false,
          resource_group_pattern: env.resourceGroupPattern,
          ...result,
        })
        .onConflict((c) =>
          c.column("id").doUpdateSet({
            ...result,
            ...(failed &&
              !changed && {
                next_check_at: sql<Date>`now() + least(interval '24 hours',
                  greatest(interval '5 minutes',2*(environment.next_check_at-environment.checked_at)))`,
              }),
            // The new revision discards Drift and inventory reads in flight.
            ...(changed && {
              revision: sql<number>`environment.revision + 1`,
            }),
          }),
        )
        .execute();
      for (let offset = 0; members && offset < members.length; offset += 1000)
        await trx
          .insertInto("environment_member")
          .values(
            members
              .slice(offset, offset + 1000)
              .map((resource) => ({ environment_id: env.id, resource })),
          )
          .execute();
      await trx
        .deleteFrom("permission_check")
        .where("environment_id", "=", env.id)
        .execute();
      const asgWriters = new Map(
        env.check.roles.flatMap((r) =>
          r.role === "ASG Writer"
            ? [
                [
                  r.scope,
                  JSON.stringify({
                    missing: r.missing,
                    unverified: r.unverified,
                  }),
                ] as const,
              ]
            : [],
        ),
      );
      const roles = env.check.roles.flatMap(({ role, ...r }) =>
        role === "ASG Writer"
          ? []
          : [
              {
                ...r,
                role,
                environment_id: env.id,
                asg_writer:
                  role === "Writer" ? asgWriters.get(r.scope) : undefined,
              },
            ],
      );
      for (let offset = 0; offset < roles.length; offset += 1000)
        await trx
          .insertInto("permission_check")
          .values(roles.slice(offset, offset + 1000))
          .execute();
    }
    return true;
  });
}
