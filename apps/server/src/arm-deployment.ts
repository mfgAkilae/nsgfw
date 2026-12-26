import { isDeepStrictEqual } from "node:util";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import {
  reservedZoneSubnet,
  excludesZoneDelegation,
} from "@nsgfw/model/inventory";
import {
  armMatches,
  armDifferences,
  usableEtag,
  ArmFailure,
  checkScope,
  subscriptionScope,
  type deploymentArm,
  type EnvironmentAccess,
} from "@nsgfw/azure";
import {
  withRecoveryWrite,
  dueRecoveryOverwrites,
  RecoveryWriteHeld,
  recoveryStatus,
  dueArmDeployments,
  environmentCatalog,
  runArmDeployment,
  scaleSetNic,
  type ArmWorkerClock,
  type ArmWrite,
  type DeploymentPrecheck,
  type WriteResult,
  type WritePermit,
  type openDatabase,
} from "@nsgfw/db";

import { adoptedOnly, deploymentPrecheck } from "./deployment-precheck.js";
type Adapter = Omit<ReturnType<typeof deploymentArm>, "handover">;
type Resource = Awaited<ReturnType<Adapter["get"]>>;
function provisioning(live: Resource) {
  return (
    live?.properties as { provisioningState?: string } | undefined
  )?.provisioningState?.toLowerCase();
}
function retry(reason: string, delay = 1000): WriteResult {
  return { status: "retry", reason, delay };
}
function sameSet(actual: unknown, expected: readonly string[]) {
  return (
    Array.isArray(actual) &&
    actual.every((v: unknown) => typeof v === "string") &&
    JSON.stringify(actual.map((v: string) => v.toLowerCase()).sort()) ===
      JSON.stringify(expected.map((v) => v.toLowerCase()).sort())
  );
}
function onboardingCheck(
  step: ArmWrite,
  live: Resource,
): WriteResult | undefined {
  if (!step.onboarding) return;
  const { pin, observed, gateway, endpointIds } = step.onboarding;
  if (
    !pin?.prefixes.length ||
    !pin.region ||
    !pin.privateEndpointNetworkPolicies
  )
    return { status: "failed", reason: "Missing pinned subnet facts." };
  const id = step.onboarding.subnetId.toLowerCase();
  const properties = live?.properties as Record<string, unknown> | undefined;
  const ids = (refs: unknown) =>
    Array.isArray(refs)
      ? refs.map((r: { id?: unknown } | null) => r?.id)
      : undefined;
  const name = id.split("/").at(-1) ?? "";
  if (
    !properties ||
    !armMatches(live, { kind: "subnet", nsgId: step.onboarding.nsgId }) ||
    id !== pin.vnetId.toLowerCase() + "/subnets/" + name ||
    (live?.name !== undefined &&
      (typeof live.name !== "string" || live.name.toLowerCase() !== name)) ||
    reservedZoneSubnet(name) ||
    (live?.type !== undefined &&
      (typeof live.type !== "string" ||
        live.type.toLowerCase() !==
          "microsoft.network/virtualnetworks/subnets")) ||
    (live?.location !== undefined &&
      (typeof live.location !== "string" ||
        live.location.toLowerCase() !== pin.region.toLowerCase())) ||
    !sameSet(
      properties.addressPrefixes ?? [properties.addressPrefix],
      pin.prefixes,
    )
  )
    return {
      status: "failed",
      reason:
        "Subnet identity, association or prefixes differ from pinned facts.",
    };
  const delegations = properties.delegations ?? [];
  if (
    !Array.isArray(delegations) ||
    delegations.some((d: { properties?: { serviceName?: unknown } } | null) => {
      const service = d?.properties?.serviceName;
      return (
        typeof service !== "string" ||
        !service ||
        excludesZoneDelegation(service)
      );
    })
  )
    return {
      status: "failed",
      reason: "Ineligible or unknown subnet delegation.",
    };
  if (!observed) return retry("Current scoped subnet inventory unavailable.");
  if (observed.reasons.length)
    return {
      status: "failed",
      reason:
        "Subnet is ineligible: " +
        observed.reasons.map((r) => r.code).join(", "),
    };
  if (
    observed.name.toLowerCase() !== name ||
    observed.vnetId.toLowerCase() !== pin.vnetId.toLowerCase() ||
    observed.region.toLowerCase() !== pin.region.toLowerCase() ||
    observed.nsgId?.toLowerCase() !== step.onboarding.nsgId?.toLowerCase() ||
    !sameSet(observed.prefixes, pin.prefixes)
  )
    return {
      status: "failed",
      reason:
        "Scoped inventory differs from pinned subnet identity, association or prefixes.",
    };
  const configs = observed.applicationGatewayIPConfigurationIds ?? [];
  if (
    gateway !== Boolean(observed.applicationGatewayV2) ||
    (gateway && !configs.length) ||
    !sameSet(
      ids(properties.applicationGatewayIPConfigurations ?? []),
      configs,
    ) ||
    !sameSet(ids(properties.privateEndpoints ?? []), endpointIds) ||
    !sameSet(observed.privateEndpointIps, pin.privateEndpointIps ?? []) ||
    observed.privateEndpointNetworkPolicies !==
      pin.privateEndpointNetworkPolicies ||
    properties.privateEndpointNetworkPolicies !==
      pin.privateEndpointNetworkPolicies
  )
    return {
      status: "failed",
      reason: "Subnet platform facts differ from pinned inventory.",
    };
}
function confirmedReadback(
  step: ArmWrite,
  live: Resource,
): WriteResult | undefined {
  const state = provisioning(live);
  if (
    step.status === "inflight" &&
    (!live || state === "succeeded") &&
    armMatches(live, step.target)
  )
    return {
      status: "confirmed",
      observed:
        step.target?.kind === "nsg" && typeof live?.location === "string"
          ? { ...step.target, location: live.location }
          : step.target,
    };
}
class DispatchHeld extends Error {
  constructor(readonly outcome: WriteResult) {
    super("ARM dispatch held.");
  }
}

async function deliver(
  db: ReturnType<typeof openDatabase>,
  tenantId: string,
  environmentId: string,
  arm: Adapter,
  step: ArmWrite,
  start: (region?: string | null) => Promise<WritePermit>,
  succeeded: () => Promise<void>,
  recheck?: () => Promise<WriteResult | undefined>,
): Promise<WriteResult> {
  try {
    // A membership Overwrite writes member steps from the reviewed Azure
    // state; each step expects its own baseline like a Deployment's.
    const memberStep = step.kind === "updateNic";
    if (
      step.overwrite &&
      !memberStep &&
      !isDeepStrictEqual(step.previous, step.target)
    )
      return { status: "superseded" };
    let operationReason: string | undefined;
    let operationFailed = false,
      terminal = false;
    // On takeover the resource may already have reached its target while ARM's monitor lags.
    const takeover = step.recovering
      ? { live: await arm.get(step.resource_id) }
      : undefined;
    if (takeover) {
      const confirmed = confirmedReadback(step, takeover.live);
      if (confirmed) return confirmed;
    }
    if (step.operation) {
      const poll = await arm.poll(step.operation);
      operationFailed = poll.failed === true;
      operationReason = poll.reason;
      terminal = poll.terminal === true;
      if (terminal && !operationFailed) await succeeded();
      if (!poll.done)
        return retry("Waiting for ARM operation.", Math.max(250, poll.delay));
    }
    // The operation may have applied while we polled after the takeover GET.
    const live =
      takeover && !step.operation
        ? takeover.live
        : await arm.get(step.resource_id);
    const state = provisioning(live);
    if (
      live &&
      (!state || !["succeeded", "failed", "canceled"].includes(state))
    )
      return retry("Waiting for terminal resource provisioning state.");
    const confirmed = confirmedReadback(step, live);
    if (confirmed) return confirmed;
    if (step.overwrite && step.target && armMatches(live, step.target)) {
      if (!live || state === "succeeded")
        return { status: "confirmed", observed: step.target };
    }
    if (step.readOnlyProbe)
      return retry("Previous ARM operation remains unresolved.");
    const matchesReview =
      step.overwrite && step.target && !memberStep
        ? isDeepStrictEqual(armDifferences(live, step.target), step.overwrite)
        : armMatches(live, step.previous) ||
          Boolean(
            step.adopted &&
            step.previous &&
            adoptedOnly(armDifferences(live, step.previous), step.adopted),
          );
    if (!matchesReview)
      return {
        status: "failed",
        reason:
          step.status === "inflight" &&
          step.accepted &&
          !operationFailed &&
          !step.superseded &&
          live &&
          step.target &&
          state === "succeeded"
            ? "Written resource differs from the requested fields."
            : "Drift",
        resolved:
          terminal || (step.recovering && !step.operation && !step.accepted),
      };
    if (
      !step.recovering &&
      (operationFailed ||
        (step.accepted && (state === "failed" || state === "canceled")))
    )
      return {
        status: "failed",
        reason: operationReason || "ARM operation failed.",
        resolved: terminal,
      };
    if (
      (step.accepted && (!step.recovering || !terminal) && !step.superseded) ||
      (step.superseded && step.status === "inflight" && !terminal)
    )
      return retry("Waiting for target readback.");
    if (step.superseded) return { status: "superseded" };
    const imported = Boolean(
      step.sourcePolicy || (step.onboarding && step.target?.kind === "nsg"),
    );
    if (!imported) {
      const eligibility = onboardingCheck(step, live);
      if (eligibility) return eligibility;
    }
    if (live && !usableEtag(live.etag))
      return {
        status: "failed",
        reason: "Missing or invalid ARM resource ETag.",
      };
    if (step.expired && !step.recovering)
      return retry("ARM retry deadline reached.");
    if (
      step.target?.kind === "nsg" &&
      !step.target.location &&
      typeof live?.location !== "string"
    )
      return { status: "failed", reason: "Missing pinned NSG location." };
    if (imported) {
      if (step.target?.kind === "nsg") {
        const observed = step.onboarding?.source;
        if (
          !observed ||
          !armMatches(
            {
              properties: {
                securityRules: observed.rules,
                subnets: observed.subnetIds.map((id) => ({ id })),
                networkInterfaces: observed.nicIds.map((id) => ({ id })),
              },
            },
            step.previous,
          )
        )
          return {
            status: "failed",
            resolved: true,
            reason:
              "Scoped inventory differs from the reviewed adoption source.",
          };
      }
      if (step.sourcePolicy) {
        const source = await arm.get(step.sourcePolicy.id);
        if (
          !source ||
          provisioning(source) !== "succeeded" ||
          !step.sourcePolicy.baseline ||
          !armMatches(source, step.sourcePolicy.baseline)
        )
          return {
            status: "failed",
            resolved: true,
            reason: "Import source NSG policy or associations changed.",
          };
      }
      const subnet =
        step.onboarding && step.target?.kind === "nsg"
          ? await arm.get(step.onboarding.subnetId)
          : live;
      if (subnet && provisioning(subnet) !== "succeeded")
        return {
          status: "retry",
          delay: 1000,
          rejected: true,
          reason: "Waiting for subnet provisioning.",
        };
      const eligibility = onboardingCheck(step, subnet);
      if (eligibility)
        return eligibility.status === "retry"
          ? { ...eligibility, rejected: true }
          : { ...eligibility, resolved: true };
    }
    const result = await arm.write(
      step.resource_id,
      live,
      step.target,
      async () => {
        const permit = await start(
          step.region ??
            (typeof live?.location === "string" ? live.location : null),
        );
        if (typeof permit === "object")
          throw new DispatchHeld({
            status: "retry",
            delay: permit.waitMs,
            deferred: true,
          });
        if (permit === "precheckRequired")
          throw new DispatchHeld({ status: "retry", recheck: true, delay: 0 });
        if (permit === "unknownRegion")
          throw new DispatchHeld({
            status: "failed",
            reason: "Missing regional write budget scope.",
          });
        if (permit === "superseded")
          throw new DispatchHeld(
            step.status === "inflight"
              ? retry("Waiting for target readback.")
              : { status: "superseded" },
          );
        if (permit === "outsideEnvironment")
          throw new DispatchHeld({
            status: "failed",
            reason: "Environment membership changed.",
          });
        if (permit === "uncertain")
          throw new DispatchHeld({
            status: "failed",
            reason: "Conflicting ARM operation remains unresolved.",
          });
        if (permit === "busy")
          throw new DispatchHeld({
            status: "retry",
            delay: 600,
            deferred: true,
          });
        if (permit === "inventoryChanged")
          throw new DispatchHeld({
            status: "retry",
            delay: 250,
            rejected: true,
            reason: "Scoped subnet inventory changed before write.",
          });
        if (step.dispatchDeadline === undefined)
          throw new Error("Missing ARM dispatch deadline.");
        return step.dispatchDeadline;
      },
      (send) =>
        withRecoveryWrite(
          db,
          step.recoveryActor
            ? {
                kind: "overwrite",
                tenantId,
                environmentId,
                actor: step.recoveryActor,
                recoverySince: step.recoveryActor.recoverySince,
                resourceId: step.resource_id,
              }
            : "automatic",
          (bound) => {
            if (bound !== undefined && bound !== step.resource_id)
              throw new RecoveryWriteHeld("Resource changed");
            return send();
          },
          environmentId,
        ),
    );
    if (result.succeeded) await succeeded();
    return {
      status: "retry",
      operation: result.operation,
      delay: result.delay,
      accepted: true,
    };
  } catch (error) {
    if (error instanceof RecoveryWriteHeld)
      return {
        status: "retry",
        delay: 60000,
        rejected: true,
        deferred: true,
        reason: "Recovery gate closed",
      };
    if (error instanceof DispatchHeld) return error.outcome;
    // A 403 in the middle of a Deployment runs the permission check once more;
    // only a right that is still missing makes the error permanent.
    if (error instanceof ArmFailure && error.authorizationFailed && recheck) {
      const denied = await recheck();
      if (!denied)
        return {
          status: "retry",
          delay: 1000,
          rejected: true,
          resolved: true,
          reason: error.message,
        };
      if (denied.status === "retry")
        return { ...denied, rejected: true, resolved: true };
      return { status: "failed", reason: error.message, resolved: true };
    }
    if (error instanceof ArmFailure && error.retryMs === undefined)
      return {
        status: "failed",
        reason: error.message,
        resolved: error.writeRejected,
      };
    return {
      status: "retry",
      delay:
        error instanceof ArmFailure || error instanceof AzureReadDeferred
          ? (error.retryMs ?? 1000)
          : 1000,
      ...(error instanceof ArmFailure &&
        error.writeCooldownMs !== undefined && {
          cooldownMs: error.writeCooldownMs,
        }),
      rejected: error instanceof ArmFailure && error.writeRejected,
      reason:
        error instanceof ArmFailure
          ? error.message
          : "ARM request unavailable.",
    };
  }
}
export function armDeploymentJobs(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  azure: EnvironmentAccess,
  arm: Adapter,
  policy?: DeploymentPrecheck,
) {
  const clock: ArmWorkerClock = {};
  return {
    async due() {
      const recovery = await recoveryStatus(db);
      if (!recovery.checkComplete || recovery.identityDecisionRequired)
        return [];
      return recovery.mode === "normal"
        ? dueArmDeployments(db, tenant)
        : dueRecoveryOverwrites(db, tenant);
    },
    async deploy(requestTenant: string, env: string) {
      if (requestTenant !== tenant) return;
      const recovery = await recoveryStatus(db);
      if (!recovery.checkComplete || recovery.identityDecisionRequired) return;
      const [entry] = await environmentCatalog(db, tenant, env);
      if (!entry || entry.environment.deploymentMode !== "ARM") return;
      const { environment } = entry;
      const checked = new Map<string, boolean>();
      // Membership writes need the optional ASG Writer role (ADR 0024).
      const members = new Set(["createAsg", "deleteAsg", "updateNic"]);
      async function access(
        resourceId: string,
        kind?: string,
      ): Promise<WriteResult | undefined> {
        const scope = resourceId.split("/").slice(0, 3).join("/").toLowerCase();
        if (
          environment.check.inventory !== "verified" ||
          !environment.subscriptionIds.some(
            (sub) => subscriptionScope(sub).toLowerCase() === scope,
          )
        )
          return {
            status: "failed",
            reason: "Resource outside verified Environment.",
          };
        const asgWriter = kind !== undefined && members.has(kind);
        const entry = (asgWriter ? "asg|" : "") + scope;
        if (!checked.has(entry)) {
          const roles = await checkScope(
            azure,
            scope,
            asgWriter ? ["Reader", "ASG Writer"] : ["Reader", "Writer"],
            true,
          ).catch((error: unknown) => {
            if (error instanceof AzureReadDeferred) return error;
            throw error;
          });
          if (roles instanceof AzureReadDeferred)
            return {
              status: "retry",
              delay: roles.retryMs,
              deferred: true,
              reason: roles.message,
            };
          checked.set(
            entry,
            roles.every((r) => !r.missing.length && !r.unverified.length),
          );
        }
        if (!checked.get(entry))
          return {
            status: "failed",
            reason: asgWriter
              ? "ASG Writer permissions unavailable."
              : "Deployment permissions unavailable.",
          };
      }
      await runArmDeployment(
        db,
        tenant,
        env,
        async (step, start, succeeded) => {
          // Only an earlier release planned such a write. A Deployment that
          // holds one is planned again as soon as nothing is in flight.
          if (scaleSetNic(step.resource_id)) {
            const reason =
              "Not writable: interface of a scale set or AKS node pool.";
            return step.overwrite
              ? { status: "failed", resolved: true, reason }
              : retry(reason);
          }
          for (const id of [
            step.resource_id,
            step.onboarding?.subnetId,
            step.sourcePolicy?.id,
          ]) {
            if (!id) continue;
            const denied = await access(
              id,
              id === step.resource_id ? step.kind : undefined,
            );
            if (denied) return denied;
          }
          if (step.overwrite && step.status === "pending") {
            try {
              const failure = await deploymentPrecheck(arm, policy)(
                [
                  {
                    resourceId: step.resource_id,
                    environmentId: env,
                    region: step.region,
                    kind:
                      step.kind === "updateNsg" &&
                      step.overwrite.some((d) => d.field === "resource")
                        ? "createNsg"
                        : step.kind,
                    previous: step.previous,
                    target: step.target,
                    reviewedDrift: step.overwrite,
                  },
                ],
                {
                  stage: "deployment",
                  version: step.version,
                  environmentId: env,
                },
              );
              if (failure) return { status: "failed", reason: failure };
            } catch (error) {
              if (
                error instanceof ArmFailure ||
                error instanceof AzureReadDeferred
              )
                return retry(
                  "Deployment pre-check unavailable.",
                  error.retryMs,
                );
              throw error;
            }
          }
          return deliver(db, tenant, env, arm, step, start, succeeded, () => {
            checked.clear();
            return access(step.resource_id, step.kind);
          });
        },
        async (id, target) => {
          try {
            const denied = await access(id);
            if (denied) return denied;
            const live = await arm.get(id);
            if (live && provisioning(live) !== "succeeded")
              return retry("Waiting for successful resource readback.");
            return armMatches(live, target)
              ? { status: "confirmed" }
              : { status: "failed", reason: "Drift" };
          } catch (error) {
            if (error instanceof ArmFailure && error.retryMs === undefined)
              return { status: "failed", reason: error.message };
            return retry(
              "Final resource readback unavailable.",
              error instanceof ArmFailure || error instanceof AzureReadDeferred
                ? error.retryMs
                : undefined,
            );
          }
        },
        async (resources, context) => {
          const denied = new Map<string, string>();
          const eligible = [];
          for (const item of resources) {
            const failure = await access(item.resourceId, item.kind);
            if (failure?.status === "retry")
              return {
                retryMs: failure.delay,
                reason: failure.reason ?? "Permission check deferred.",
              };
            if (failure)
              denied.set(
                item.resourceId,
                failure.reason ?? "Deployment permissions unavailable.",
              );
            else eligible.push(item);
          }
          try {
            const failure = await deploymentPrecheck(
              arm,
              policy,
              denied,
            )(eligible, context);
            return { failure, denied };
          } catch (error) {
            if (
              (error instanceof ArmFailure ||
                error instanceof AzureReadDeferred) &&
              error.retryMs !== undefined
            )
              return { retryMs: error.retryMs, reason: error.message };
            throw error;
          }
        },
        undefined,
        clock,
        recovery.mode === "recovery",
      );
    },
  };
}
