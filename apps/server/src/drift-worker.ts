import {
  armDifferences,
  changedNetworkResources,
  readAvnmRules,
  readNicNsgs,
  type azureRead,
  type deploymentArm,
  type EnvironmentAccess,
} from "@nsgfw/azure";
import {
  dueDriftChecks,
  runDriftCheck,
  type DriftReader,
  type openDatabase,
} from "@nsgfw/db";

import { verifyInventoryReadAccess } from "./network-inventory.js";

export function driftJobs(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  azure: EnvironmentAccess,
  read: ReturnType<typeof azureRead>,
  arm: Pick<ReturnType<typeof deploymentArm>, "get">,
) {
  const reader: DriftReader = {
    authorize: (env) => verifyInventoryReadAccess(azure, env),
    changes: (subscriptions, since, until) =>
      changedNetworkResources(read, subscriptions, since, until),
    async securityLayers(subscriptions, targets) {
      const nic = readNicNsgs(
        read,
        (id) => arm.get(id),
        subscriptions,
        targets.nic,
      ).catch(() => new Map<string, null>());
      const avnm = new Map<
        string,
        Awaited<ReturnType<typeof readAvnmRules>> | null
      >();
      for (const vnet of targets.avnm)
        avnm.set(vnet, await readAvnmRules(read, vnet).catch(() => null));
      return { avnm, nic: await nic };
    },
    async observe(id, target) {
      const resource = await arm.get(id);
      const properties = resource?.properties as
        { provisioningState?: string } | undefined;
      const state = properties?.provisioningState?.toLowerCase();
      if (state && state !== "succeeded" && state !== "failed")
        throw new Error("Resource provisioning is still in progress.");
      return target ? armDifferences(resource, target) : [];
    },
  };
  return {
    due: () => dueDriftChecks(db, tenant),
    async observe(requestTenant: string, env: string) {
      if (requestTenant === tenant)
        await runDriftCheck(db, tenant, env, reader);
    },
  };
}
