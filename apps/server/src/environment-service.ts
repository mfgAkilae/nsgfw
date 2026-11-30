import { randomUUID } from "node:crypto";
import {
  checkScope,
  managementScope,
  subscriptionScope,
  type EnvironmentAccess,
  type GroupInventory,
  type ServiceTagAccess,
} from "@nsgfw/azure";
import {
  azureDevOpsEnabled,
  environmentCatalog,
  refreshServiceTagCatalog,
  duePermissionTenants,
  saveObservations,
  type openDatabase,
  type AccessActor,
} from "@nsgfw/db";
import type {
  Environment,
  EnvironmentInput,
  EnvironmentScope,
  TerraformSettings,
  PermissionCheck,
  RoleCheck,
} from "@nsgfw/model/environments";

import {
  sameTerraformRepository,
  terraformRoot,
} from "@nsgfw/model/environments";
import { GitProviderUnavailable, type RepositoryWriter } from "@nsgfw/git";

export interface EnvironmentContext {
  git?: RepositoryWriter;
  db: ReturnType<typeof openDatabase>;
  tenantId: string;
  azure: EnvironmentAccess;
}
type Inspection = {
  check: PermissionCheck;
  members: string[];
  subscriptionIds: string[];
};

type Access = EnvironmentAccess | undefined;

async function groupSnapshot(azure: Access, id: string) {
  const roles = await checkScope(azure, managementScope(id), ["Reader"]);
  const tree: GroupInventory | undefined = await azure
    ?.groupInventory(id)
    .catch(() => undefined);
  const hierarchyActions = [
    "Microsoft.Management/managementGroups/read",
    "Microsoft.Resources/subscriptions/read",
  ];
  const incomplete = roles.some((r) =>
    [...r.missing, ...r.unverified].some((action) =>
      hierarchyActions.includes(action),
    ),
  );
  return { roles, tree, complete: Boolean(tree) && !incomplete };
}

async function inspect(
  azure: Access,
  scope: EnvironmentScope,
  previousSubscriptions: string[] = [],
  terraform?: TerraformSettings,
): Promise<Inspection> {
  const roles: RoleCheck[] = [];
  const members: string[] = [];
  let inventory: PermissionCheck["inventory"] = "verified";
  let subscriptionIds: string[];
  let canInspect = true;
  if (scope.kind === "managementGroup") {
    const group = await groupSnapshot(azure, scope.groupId);
    roles.push(...group.roles);
    if (!group.complete) inventory = "unreadable";
    canInspect = group.complete;
    subscriptionIds = group.tree?.subscriptions ?? previousSubscriptions;
    if (group.tree)
      members.push(
        ...group.tree.groups.map((id) => managementScope(id).toLowerCase()),
      );
  } else subscriptionIds = scope.subscriptionIds;

  // Limit concurrent ARM calls even when a management group contains hundreds of subscriptions.
  for (let offset = 0; offset < subscriptionIds.length; offset += 8) {
    const batch = await Promise.all(
      subscriptionIds.slice(offset, offset + 8).map(async (id) => {
        const resource = subscriptionScope(id);
        const verified =
          canInspect &&
          (await azure?.verifySubscription(id).then(
            () => true,
            () => false,
          ));
        return {
          resource,
          verified,
          roles: await checkScope(
            verified ? azure : undefined,
            resource,
            terraform ? ["Reader"] : ["Reader", "Writer", "ASG Writer"],
          ),
        };
      }),
    );
    for (const sub of batch) {
      if (!sub.verified) inventory = "unreadable";
      members.push(sub.resource);
      roles.push(...sub.roles);
    }
  }
  return {
    check: { checkedAt: new Date().toISOString(), inventory, roles },
    members,
    subscriptionIds,
  };
}

function duplicates(lists: string[][]) {
  const seen = new Set<string>(),
    repeated = new Set<string>();
  for (const list of lists)
    for (const member of list) {
      if (seen.has(member)) repeated.add(member);
      seen.add(member);
    }
  return repeated;
}
export async function onboard(
  ctx: EnvironmentContext,
  input: EnvironmentInput,
  preview: boolean,
  actor: AccessActor & { name: string },
) {
  const before = await environmentCatalog(ctx.db, ctx.tenantId);
  const candidate = await inspect(ctx.azure, input.scope, [], input.terraform);
  const { check } = candidate;
  if (
    check.inventory !== "verified" ||
    check.roles.some(
      (r) => r.role === "Reader" && (r.unverified.length || r.missing.length),
    )
  )
    return { status: 422, body: { code: "access", check } };
  // Resolve existing dynamic scopes afresh. Also keep last-known subscriptions reserved until the worker reconciles them.
  const reserved = new Set(before.flatMap((row) => row.members));
  for (const { environment } of before) {
    if (environment.scope.kind !== "managementGroup") continue;
    const snapshot = await groupSnapshot(ctx.azure, environment.scope.groupId);
    if (!snapshot.complete || !snapshot.tree)
      return { status: 503, body: { code: "existingInventory" } };
    for (const id of snapshot.tree.groups)
      reserved.add(managementScope(id).toLowerCase());
    for (const id of snapshot.tree.subscriptions)
      reserved.add(subscriptionScope(id));
  }
  if (candidate.members.some((m) => reserved.has(m)))
    return { status: 409, body: { code: "overlap" } };
  let repositoryAllowsAutoMerge: boolean | undefined;
  if (input.terraform) {
    const settings = input.terraform;
    const roots = candidate.subscriptionIds.map((id) =>
      terraformRoot(settings.pathPattern, id),
    );
    if (
      !settings.pathPattern.includes("{subscriptionId}") &&
      (input.scope.kind === "managementGroup" || roots.length > 1)
    )
      return { status: 422, body: { code: "terraformPathPattern" } };
    if (
      settings.provider === "AzureDevOps" &&
      !(await azureDevOpsEnabled(ctx.db))
    )
      return { status: 409, body: { code: "azureDevOpsDisabled" } };
    if (!ctx.git) return { status: 503, body: { code: "gitUnavailable" } };
    if (
      before.some(
        ({ environment }) =>
          environment.terraform &&
          sameTerraformRepository(environment.terraform, settings),
      )
    )
      return { status: 409, body: { code: "terraformRepositoryInUse" } };
    try {
      repositoryAllowsAutoMerge = await ctx.git.allowsAutoMerge(settings);
    } catch (error) {
      if (error instanceof GitProviderUnavailable)
        return { status: 503, body: { code: "gitUnavailable" } };
      return { status: 422, body: { code: "gitRepositoryAccess" } };
    }
  }
  const gitCheck =
    repositoryAllowsAutoMerge === undefined
      ? {}
      : { repositoryAllowsAutoMerge };
  if (preview) return { status: 200, body: { ...check, ...gitCheck } };

  const env: Environment = {
    ...input,
    ...gitCheck,
    flushConnection: input.flushConnection ?? false,
    id: randomUUID(),
    subscriptionIds: candidate.subscriptionIds,
    check,
  };
  const saved = await saveObservations(
    ctx.db,
    ctx.tenantId,
    before,
    [{ environment: env, members: candidate.members }],
    actor,
  );
  if (saved === "forbidden")
    return { status: 403, body: { code: "adminRequired" } };
  return saved
    ? { status: 201, body: env }
    : { status: 409, body: { code: "catalogChanged" } };
}

export async function refreshDuePermissions(ctx: {
  db: EnvironmentContext["db"];
  tenantId?: string;
  azure?: EnvironmentAccess;
}) {
  const tenants = await duePermissionTenants(ctx.db);
  for (const row of tenants) {
    const azure = ctx.tenantId === row.tenant_id ? ctx.azure : undefined;
    await refreshTenant(ctx.db, row.tenant_id, azure);
  }
}

async function refreshTenant(
  db: EnvironmentContext["db"],
  tenantId: string,
  azure: Access,
) {
  const before = await environmentCatalog(db, tenantId);
  const observations = [];
  for (const { environment, members } of before) {
    const observation = await inspect(
      azure,
      environment.scope,
      environment.subscriptionIds,
      environment.terraform,
    );
    observations.push({
      environment,
      reserved: new Set(members),
      observation,
      // Unreadable groups may contain cached memberships. Only confirmed memberships prove overlap.
      confirmedMembers:
        environment.scope.kind === "subscriptions" ||
        observation.check.inventory === "verified"
          ? observation.members
          : [],
    });
  }
  const overlapping = duplicates(observations.map((o) => o.confirmedMembers));
  const unknown = observations.some(
    (o) => o.observation.check.inventory !== "verified",
  );
  // Apply the partition as a unit. Never release a reservation based on incomplete or conflicting observations.
  const replaceMembers = !unknown && !overlapping.size;
  const updates = observations.map(
    ({ environment, observation, confirmedMembers, reserved }) => {
      const check = observation.check;
      if (confirmedMembers.some((m) => overlapping.has(m)))
        check.inventory = "overlap";
      else if (
        !replaceMembers &&
        (observation.members.length !== reserved.size ||
          observation.members.some((m) => !reserved.has(m)))
      )
        check.inventory = "unreadable";
      return {
        environment: { ...environment, check },
        members: replaceMembers ? observation.members : null,
      };
    },
  );
  if (!(await saveObservations(db, tenantId, before, updates)))
    throw new Error("Environment catalog changed during the daily check.");
}

export async function refreshEnvironmentServiceTags(
  db: EnvironmentContext["db"],
  tenantId: string,
  azure: ServiceTagAccess,
) {
  const catalog = await environmentCatalog(db, tenantId);
  const now = new Date();
  const scopeVerified = catalog.every(
    ({ environment: { check, subscriptionIds } }) => {
      if (
        check.inventory !== "verified" ||
        now.getTime() - Date.parse(check.checkedAt) >= 86_400_000
      )
        return false;
      const action = "Microsoft.Network/virtualNetworks/read";
      const readableScopes = new Set(
        check.roles
          .filter(
            (r) =>
              r.role === "Reader" &&
              !r.missing.includes(action) &&
              !r.unverified.includes(action),
          )
          .map((r) => r.scope),
      );
      return subscriptionIds.every((id) =>
        readableScopes.has(subscriptionScope(id)),
      );
    },
  );
  await refreshServiceTagCatalog(
    db,
    catalog.flatMap(({ environment }) => environment.subscriptionIds),
    azure,
    now,
    scopeVerified,
    tenantId,
  );
}
