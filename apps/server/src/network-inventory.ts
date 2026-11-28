import {
  checkScope,
  subscriptionScope,
  type EnvironmentAccess,
} from "@nsgfw/azure";
import {
  dueNetworkReads,
  environmentCatalog,
  saveNetworkRead,
  type openDatabase,
} from "@nsgfw/db";
import type { Environment } from "@nsgfw/model/environments";
import type { NetworkObservation } from "@nsgfw/model/inventory";

type Db = ReturnType<typeof openDatabase>;
export async function verifyInventoryReadAccess(
  azure: EnvironmentAccess,
  env: Environment,
) {
  // ARG silently filters inaccessible resources. Confirm current Reader access
  // at each subscription before treating missing rows as observed absence.
  for (const sub of env.subscriptionIds) {
    const [reader] = await checkScope(azure, subscriptionScope(sub), [
      "Reader",
    ]);
    if (!reader || reader.missing.length || reader.unverified.length)
      throw new Error("Reader unverified.");
  }
  if (env.scope.kind === "managementGroup") {
    const tree = await azure.groupInventory(env.scope.groupId);
    if (
      tree.subscriptions.length !== env.subscriptionIds.length ||
      tree.subscriptions.some((sub) => !env.subscriptionIds.includes(sub))
    )
      throw new Error("Environment membership changed.");
  }
}

export function inventoryJobs(
  db: Db,
  source?: {
    tenantId: string;
    azure: EnvironmentAccess;
    read(subscriptions: string[]): Promise<NetworkObservation>;
  },
) {
  return {
    due: () => dueNetworkReads(db),
    async observe(tenantId: string, environmentId: string) {
      const [current] = await environmentCatalog(db, tenantId, environmentId);
      if (!current) return;
      const { environment: env, revision } = current;
      let snapshot: NetworkObservation | null = null;
      try {
        if (
          !source ||
          source.tenantId !== tenantId ||
          env.check.inventory !== "verified"
        )
          throw new Error("Environment membership unverified.");
        await verifyInventoryReadAccess(source.azure, env);
        snapshot = await source.read(env.subscriptionIds);
      } catch {
        // Keep the last complete observation. Persist only the outcome, never Azure response bodies.
      }
      await saveNetworkRead(db, environmentId, revision, snapshot);
    },
  };
}

export function toolSubnets(setting: string | undefined) {
  if (!setting?.trim()) return [];
  const ids = setting.split(",").map((s) => s.trim().toLowerCase());
  if (
    ids.some(
      (s) =>
        !/^\/subscriptions\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\/resourcegroups\/[^/\s]+\/providers\/microsoft\.network\/virtualnetworks\/[^/\s]+\/subnets\/[^/\s]+$/.test(
          s,
        ),
    )
  )
    throw new Error("Invalid NSGFW_TOOL_SUBNET_IDS.");
  return ids;
}
