import { checkPolicyRestrictions, type PolicyFinding } from "@nsgfw/azure";
import type { ArmTarget } from "@nsgfw/model/environments";

interface PlannedWrite {
  resourceId: string;
  target: ArmTarget | null;
}

export interface ResourcePolicyFinding extends PolicyFinding {
  resourceId: string;
}

export function policyPrecheck(
  read: Parameters<typeof checkPolicyRestrictions>[0],
  arm: { get(id: string): Promise<Record<string, unknown> | null> },
) {
  return async (writes: readonly PlannedWrite[]) => {
    const findings: ResourcePolicyFinding[] = [];
    for (const { resourceId, target } of writes) {
      const live = await arm.get(resourceId);
      const result = await checkPolicyRestrictions(
        read,
        resourceId,
        live,
        target,
      );
      findings.push(...result.map((finding) => ({ ...finding, resourceId })));
    }
    return {
      findings,
      blocked: findings.some((f) => f.effect.toLowerCase() === "deny"),
    };
  };
}

export function policyGate(
  check: ReturnType<typeof policyPrecheck>,
): import("@nsgfw/db").DeploymentPrecheck {
  return async (writes) =>
    (await check(writes)).blocked
      ? "Azure Policy denies a planned write."
      : null;
}
