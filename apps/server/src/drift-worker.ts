import {
  armDifferences,
  armMemberEvidence,
  changedNetworkResources,
  readAvnmRules,
  readNetworkInventory,
  readSubnetLayers,
  type azureRead,
  type deploymentArm,
  type EnvironmentAccess,
} from "@nsgfw/azure";
import {
  dueDriftChecks,
  dueTerraformContractChecks,
  runDriftCheck,
  type DriftReader,
  type openDatabase,
} from "@nsgfw/db";
import type { RepositoryReader } from "@nsgfw/git";
import { handoverReader } from "./recovery-handover.js";
import { checkTerraformContracts } from "./terraform-drift.js";
import { takeOverCopiedStages } from "./terraform-stages.js";

import {
  verifyEnvironmentMembership,
  verifyInventoryReader,
} from "./network-inventory.js";

export function driftJobs(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  azure: EnvironmentAccess,
  read: ReturnType<typeof azureRead>,
  arm: Pick<ReturnType<typeof deploymentArm>, "get">,
  toolSubnets: readonly string[] = [],
  git?: RepositoryReader,
) {
  const reader = (live: typeof arm): DriftReader => ({
    inventory: (subs) => readNetworkInventory(read, subs, toolSubnets),
    memberEvidence: (ids) => armMemberEvidence(read, ids),
    authorizeMembership: (env) => verifyEnvironmentMembership(azure, env),
    authorize: (env) => verifyInventoryReader(azure, env),
    changes: (subscriptions, since, until) =>
      changedNetworkResources(read, subscriptions, since, until),
    async securityLayers(subscriptions, targets) {
      // Each ARM operation proves access to just the facts it returns.
      // The broader inventory Reader role remains the gate for ARG Drift.
      const subnetLayers = readSubnetLayers(read, subscriptions, targets.nic);
      const avnm = new Map<
        string,
        Awaited<ReturnType<typeof readAvnmRules>> | null
      >();
      for (const vnet of targets.avnm)
        avnm.set(vnet, await readAvnmRules(read, vnet).catch(() => null));
      return { avnm, ...(await subnetLayers) };
    },
    async observe(id, target) {
      const resource = await live.get(id);
      const properties = resource?.properties as
        { provisioningState?: string } | undefined;
      const state = properties?.provisioningState?.toLowerCase();
      if (state && state !== "succeeded" && state !== "failed")
        throw new Error("Resource provisioning is still in progress.");
      return target ? armDifferences(resource, target) : [];
    },
  });
  return {
    async due() {
      const due = await dueDriftChecks(db, tenant);
      if (!git) return due;
      const ids = new Set(due.map((row) => row.id));
      return [
        ...due,
        ...(await dueTerraformContractChecks(db, tenant)).filter(
          (row) => !ids.has(row.id),
        ),
      ];
    },
    async observe(requestTenant: string, env: string) {
      if (requestTenant !== tenant) return;
      await takeOverCopiedStages(db, tenant, env, arm);
      await runDriftCheck(
        db,
        tenant,
        env,
        reader(await handoverReader(db, tenant, arm)),
      );
      if (git) await checkTerraformContracts(db, tenant, env, git);
    },
  };
}
