import { isDeepStrictEqual } from "node:util";
import { armDifferences } from "@nsgfw/azure";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import type { DriftDifference } from "@nsgfw/model/deployments";
import { ArmFailure, armMatches, type deploymentArm } from "@nsgfw/azure";
import {
  terraformDriftHash,
  verifiedPrecheckScopes,
  type DeploymentPrecheck,
  type openDatabase,
  type PrecheckResource,
} from "@nsgfw/db";
import { handoverReader } from "./recovery-handover.js";
import { boundedMap } from "./bounded-map.js";
import { precheckConcurrency } from "./policy-precheck.js";

type Reader = Pick<ReturnType<typeof deploymentArm>, "get" | "nsgUsage">;

/** Azure differs from the Deployed state only by differences an Adopt takes. */
export function adoptedOnly(
  differences: readonly DriftDifference[],
  adopted: readonly DriftDifference[],
) {
  return (
    differences.length > 0 &&
    differences.every((difference) =>
      adopted.some((a) => isDeepStrictEqual(a, difference)),
    )
  );
}

/** Azure shows exactly the Drift finding whose hash the committer confirmed. */
function confirmedOnly(
  live: Awaited<ReturnType<Reader["get"]>>,
  confirmed: NonNullable<PrecheckResource["confirmedDrift"]>,
) {
  if (!confirmed.baseline) return false;
  try {
    return (
      terraformDriftHash(
        confirmed.checkpoint,
        armDifferences(live, confirmed.baseline),
      ) === confirmed.hash
    );
  } catch {
    return false;
  }
}

// #90 supplies the policy evaluation (including waivers) for this stage and
// these writes. Drift and quota checks share the same pinned resource list.
// Next to writes that only close traffic for the tool, a finding does not stop
// the Deployment: stopped collects the resources whose writes fail while the
// rest deploys. Drift stops such a write on its own and Azure decides about its
// policies; every other write stops with the first finding (ADR 0022).
export function deploymentPrecheck(
  arm: Reader,
  policy?: DeploymentPrecheck,
  stopped?: Map<string, string>,
): DeploymentPrecheck {
  return async (resources, context) => {
    let failure = null as string | null;
    let quota: string | null = null;
    const closing = stopped ? resources.filter((r) => r.closesOnly) : [];
    const others = closing.length
      ? resources.filter((r) => !r.closesOnly)
      : resources;
    const drift = (item: PrecheckResource, resourceId: string) => {
      const reason = "Drift: " + resourceId;
      if (closing.length) stopped?.set(item.resourceId, reason);
      failure ??= reason;
    };
    const scopes = new Map<
      string,
      { subscription: string; region: string; creates: number }
    >();
    try {
      for (const { resourceId, related } of resources) {
        const subscription = resourceId.split("/")[2]?.toLowerCase();
        if (
          related &&
          (!subscription ||
            related.resourceId.split("/")[2]?.toLowerCase() !== subscription)
        )
          return "Import source outside verified subscription.";
      }
      const reads = await boundedMap(
        resources,
        precheckConcurrency,
        async (item) => ({
          item,
          related: item.related?.previous
            ? await arm.get(item.related.resourceId)
            : null,
          live: await arm.get(item.resourceId),
        }),
      );
      for (const { item, live, related } of reads) {
        if (
          item.related &&
          (!item.related.previous ||
            !armMatches(related, item.related.previous))
        )
          drift(item, item.related.resourceId);
        if (
          !(
            armMatches(live, item.previous) ||
            (item.reviewedDrift &&
              item.target &&
              isDeepStrictEqual(
                armDifferences(live, item.target),
                item.reviewedDrift,
              )) ||
            (item.adoptedDrift &&
              item.previous &&
              adoptedOnly(
                armDifferences(live, item.previous),
                item.adoptedDrift,
              )) ||
            (item.confirmedDrift && confirmedOnly(live, item.confirmedDrift))
          ) ||
          (item.region &&
            typeof live?.location === "string" &&
            item.region.toLowerCase() !== live.location.toLowerCase())
        )
          drift(item, item.resourceId);
        const region = (
          item.region ??
          (typeof live?.location === "string" ? live.location : "")
        ).toLowerCase();
        const subscription = item.resourceId.split("/")[2]?.toLowerCase();
        if (!subscription || !region) return "Missing regional quota scope.";
        const key = subscription + "/" + region;
        const scope = scopes.get(key) ?? { subscription, region, creates: 0 };
        if (item.kind === "createNsg") scope.creates++;
        scopes.set(key, scope);
      }
      for (const { subscription, region, creates } of scopes.values()) {
        const { currentValue, limit } = await arm.nsgUsage(
          subscription,
          region,
        );
        if (currentValue + creates > limit)
          quota ??= "NSG limit exceeded in " + subscription + "/" + region;
      }
      const restriction =
        policy && others.length ? await policy(others, context) : null;
      if (!closing.length) return failure ?? quota ?? restriction;
      if (quota) return quota;
      // A reader of one Zone sees the error of its write but not of the others.
      const reason = failure
        ? "Drift on another resource of this Deployment."
        : restriction;
      if (reason)
        for (const { resourceId } of others)
          if (!stopped?.has(resourceId)) stopped?.set(resourceId, reason);
      return null;
    } catch (error) {
      if (
        context.stage === "deployment" &&
        (error instanceof ArmFailure || error instanceof AzureReadDeferred) &&
        error.retryMs !== undefined
      )
        throw error;
      return "Live deployment pre-check unavailable.";
    }
  };
}

export function commitPrecheck(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  arm: Reader,
  policy?: DeploymentPrecheck,
): DeploymentPrecheck {
  return async (resources, context) => {
    const scopes = await verifiedPrecheckScopes(db, tenant);
    for (const item of resources) {
      const subscription = item.resourceId.split("/")[2]?.toLowerCase();
      if (!subscription || scopes.get(subscription) !== item.environmentId)
        return "Resource outside verified Environment.";
    }
    return deploymentPrecheck(await handoverReader(db, tenant, arm), policy)(
      resources,
      context,
    );
  };
}
