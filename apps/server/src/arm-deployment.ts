import {
  armMatches,
  ArmFailure,
  checkScope,
  subscriptionScope,
  type deploymentArm,
  type EnvironmentAccess,
} from "@nsgfw/azure";
import {
  dueArmDeployments,
  environmentCatalog,
  runArmDeployment,
  type ArmWrite,
  type WriteResult,
  type WritePermit,
  type openDatabase,
} from "@nsgfw/db";

type Adapter = ReturnType<typeof deploymentArm>;
async function deliver(
  arm: Adapter,
  step: ArmWrite,
  start: () => Promise<WritePermit>,
): Promise<WriteResult> {
  try {
    let operationFailed = false;
    if (step.operation) {
      const poll = await arm.poll(step.operation);
      operationFailed = poll.failed === true;
      if (!poll.done)
        return { status: "retry", delay: poll.delay, deferred: true };
    }
    const live = await arm.get(step.resource_id);
    const state = (
      live?.properties as { provisioningState?: string } | undefined
    )?.provisioningState?.toLowerCase();
    if (state && !["succeeded", "failed", "canceled"].includes(state))
      return {
        status: "retry",
        delay: 1000,
        deferred: step.status === "inflight",
      };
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
    if (!armMatches(live, step.previous))
      return { status: "failed", reason: "Drift" };
    if (
      operationFailed ||
      (step.accepted && (state === "failed" || state === "canceled"))
    )
      return { status: "failed", reason: "ARM operation failed." };
    // Allow ARM read visibility to catch up before replaying an accepted write.
    // Only the confirmed baseline can reach the replay below.
    if (step.accepted && step.readbacks < 3)
      return {
        status: "retry",
        delay: 1000,
        reason: "Waiting for target readback.",
        staleReadback: true,
      };
    if (step.superseded) return { status: "superseded" };
    if (
      step.target?.kind === "nsg" &&
      !step.target.location &&
      typeof live?.location !== "string"
    )
      return { status: "failed", reason: "Missing pinned NSG location." };
    const permit = await start();
    if (permit === "superseded") return { status: "superseded" };
    if (permit === "outsideEnvironment")
      return { status: "failed", reason: "Environment membership changed." };
    if (permit === "busy")
      return { status: "retry", delay: 600, deferred: true };
    const result = await arm.write(step.resource_id, live, step.target);
    return {
      status: "retry",
      operation: result.operation,
      delay: result.delay,
      accepted: true,
    };
  } catch (error) {
    if (error instanceof ArmFailure && error.retryMs === undefined)
      return { status: "failed", reason: error.message };
    return {
      status: "retry",
      delay: error instanceof ArmFailure ? (error.retryMs ?? 1000) : 1000,
      rejected: error instanceof ArmFailure && error.writeRejected,
      reason: "ARM request unavailable.",
    };
  }
}
export function armDeploymentJobs(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  azure: EnvironmentAccess,
  arm: Adapter,
) {
  return {
    due: () => dueArmDeployments(db, tenant),
    async deploy(requestTenant: string, env: string) {
      if (requestTenant !== tenant) return;
      const [entry] = await environmentCatalog(db, tenant, env);
      if (!entry) return;
      const { environment } = entry;
      const checked = new Set<string>();
      await runArmDeployment(db, tenant, env, async (step, start) => {
        const scope = step.resource_id
          .split("/")
          .slice(0, 3)
          .join("/")
          .toLowerCase();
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
        if (!checked.has(scope)) {
          const roles = await checkScope(azure, scope, ["Reader", "Writer"]);
          if (roles.some((r) => r.missing.length || r.unverified.length))
            return {
              status: "failed",
              reason: "Deployment permissions unavailable.",
            };
          checked.add(scope);
        }
        return deliver(arm, step, start);
      });
    },
  };
}
