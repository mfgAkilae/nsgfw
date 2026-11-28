import {
  bearerTokenAuthenticationPolicy,
  createDefaultHttpClient,
  createPipelineFromOptions,
  createPipelineRequest,
  redirectPolicyName,
} from "@azure/core-rest-pipeline";
import type { TokenCredential } from "@azure/identity";
import {
  groupId,
  subscriptionId,
  type RoleCheck,
} from "@nsgfw/model/environments";
import {
  type AzureRole,
  flowReaderCondition,
  requiredActions,
  requiredDataActions,
} from "./actions.js";

export const subscriptionScope = (id: string) =>
  "/subscriptions/" + subscriptionId.parse(id);
export const managementScope = (id: string) =>
  "/providers/Microsoft.Management/managementGroups/" + groupId.parse(id);

interface Permission {
  actions: string[];
  notActions: string[];
  dataActions: string[];
  notDataActions: string[];
  conditional: boolean;
  flowTableCondition: boolean;
}
export interface GroupInventory {
  groups: string[];
  subscriptions: string[];
}
export interface EnvironmentAccess {
  groupInventory(id: string): Promise<GroupInventory>;
  verifySubscription(id: string): Promise<void>;
  permissions(scope: string): Promise<Permission[]>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid ARM response.");
  return value as Record<string, unknown>;
}
function lower(value: unknown) {
  return typeof value === "string" ? value.toLowerCase() : undefined;
}
function strings(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((x: unknown) => typeof x === "string")
  )
    throw new Error("Invalid permissions.");
  return value;
}

export function azureEnvironmentAccess(
  tenantId: string,
  credential: TokenCredential,
  transport = createDefaultHttpClient(),
): EnvironmentAccess {
  const arm = "https://management.azure.com";
  const pipeline = createPipelineFromOptions({
    retryOptions: { maxRetries: 2 },
  });
  pipeline.removePolicy({ name: redirectPolicyName });
  pipeline.addPolicy(
    bearerTokenAuthenticationPolicy({
      credential,
      scopes: [arm + "/.default"],
    }),
  );
  async function get(url: URL) {
    const request = createPipelineRequest({
      url: url.href,
      method: "GET",
      abortSignal: AbortSignal.timeout(15000),
    });
    const response = await pipeline.sendRequest(transport, request);
    if (response.status !== 200 || !response.bodyAsText)
      throw new Error("ARM read failed.");
    return record(JSON.parse(response.bodyAsText));
  }

  return {
    async verifySubscription(id) {
      const path = subscriptionScope(id);
      const sub = await get(new URL(path + "?api-version=2022-12-01", arm));
      if (
        lower(sub.id) !== path ||
        lower(sub.subscriptionId) !== id ||
        lower(sub.tenantId) !== tenantId.toLowerCase()
      )
        throw new Error(
          "Subscription outside the configured tenant or unavailable.",
        );
    },
    async groupInventory(id) {
      const groups = new Set<string>(),
        subscriptions = new Set<string>();
      const pending = [id];
      while (pending.length) {
        const current = pending.pop();
        if (current === undefined || groups.has(current))
          throw new Error("Inconsistent hierarchy.");
        groups.add(current);
        const path = managementScope(current);
        const group = await get(
          new URL(path + "?api-version=2020-05-01&$expand=children", arm),
        );
        const properties = record(group.properties);
        if (
          lower(group.id) !== path.toLowerCase() ||
          lower(properties.tenantId) !== tenantId.toLowerCase() ||
          !Array.isArray(properties.children)
        )
          throw new Error("Incomplete management group.");
        for (const item of properties.children) {
          const child = record(item);
          if (lower(child.type) === "/subscriptions") {
            const sub = subscriptionId.parse(child.name);
            if (
              lower(child.id) !== subscriptionScope(sub) ||
              subscriptions.has(sub)
            )
              throw new Error("Inconsistent subscription membership.");
            subscriptions.add(sub);
          } else if (
            lower(child.type) === "microsoft.management/managementgroups"
          ) {
            const name = groupId.parse(child.name);
            if (lower(child.id) !== managementScope(name).toLowerCase())
              throw new Error("Invalid child group.");
            pending.push(name);
          } else throw new Error("Unknown child resource.");
        }
      }
      return { groups: [...groups], subscriptions: [...subscriptions] };
    },
    async permissions(scope) {
      const path = scope + "/providers/Microsoft.Authorization/permissions";
      let next = new URL(path + "?api-version=2022-04-01", arm);
      const seen = new Set<string>();
      const grants: Permission[] = [];
      for (;;) {
        if (
          next.origin !== arm ||
          next.username ||
          next.password ||
          next.pathname.toLowerCase() !== path.toLowerCase() ||
          seen.has(next.href)
        )
          throw new Error("Invalid ARM continuation.");
        seen.add(next.href);
        const page = await get(next);
        if (!Array.isArray(page.value))
          throw new Error("Incomplete permission list.");
        for (const value of page.value) {
          const grant = record(value);
          grants.push({
            actions: strings(grant.actions),
            notActions: strings(grant.notActions),
            dataActions: strings(grant.dataActions ?? []),
            notDataActions: strings(grant.notDataActions ?? []),
            conditional:
              grant.condition != null || grant.conditionVersion != null,
            flowTableCondition:
              grant.conditionVersion === "2.0" &&
              grant.condition === flowReaderCondition,
          });
        }
        if (page.nextLink == null) break;
        if (typeof page.nextLink !== "string" || !page.nextLink)
          throw new Error("Invalid ARM continuation.");
        next = new URL(page.nextLink, arm);
      }
      return grants;
    },
  };
}

// Azure applies NotActions within each grant. Another grant can still allow the action.
function matches(pattern: string, action: string) {
  const escaped = pattern
    .replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
    .replaceAll("*", ".*");
  return new RegExp("^" + escaped + "$", "i").test(action);
}

export async function checkScope<R extends AzureRole>(
  azure: EnvironmentAccess | undefined,
  scope: string,
  roles: R[],
): Promise<(Omit<RoleCheck, "role"> & { role: R })[]> {
  const grants = await azure?.permissions(scope).catch(() => undefined);
  return roles.map((role) => {
    const missing: string[] = [],
      unverified: string[] = [];
    const dataActions = requiredDataActions(role);
    for (const action of [...requiredActions[role], ...dataActions]) {
      const data = dataActions.includes(action);
      const allows = grants?.filter(
        (grant) =>
          (data ? grant.dataActions : grant.actions).some((p) =>
            matches(p, action),
          ) &&
          !(data ? grant.notDataActions : grant.notActions).some((p) =>
            matches(p, action),
          ),
      );
      if (!allows) unverified.push(action);
      else if (!allows.length) missing.push(action);
      else if (
        allows.every(
          (grant) =>
            grant.conditional &&
            !(role === "Flow Reader" && grant.flowTableCondition),
        )
      )
        unverified.push(action);
    }
    return { role, scope, missing, unverified };
  });
}
