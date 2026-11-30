import {
  blockingEffect,
  findingKey,
  type DeploymentPrecheck,
  type PrecheckContext,
} from "@nsgfw/db";
import { checkPolicyRestrictions, type PolicyFinding } from "@nsgfw/azure";
import type { ArmTarget } from "@nsgfw/model/environments";
import { boundedMap } from "./bounded-map.js";

// Every ARM read still passes the shared read budget and its Retry-After
// handling; the limit only bounds the calls one pre-check has in flight.
export const precheckConcurrency = 8;

interface PlannedWrite {
  kind: string;
  resourceId: string;
  target: ArmTarget | null;
}

const targetKinds = new Map<string, ArmTarget["kind"] | null>([
  ["createNsg", "nsg"],
  ["updateNsg", "nsg"],
  ["associateSubnet", "subnet"],
  ["deleteNsg", null],
  ["createAsg", "asg"],
  ["deleteAsg", null],
  ["updateNic", "nic"],
]);

export interface ResourcePolicyFinding extends PolicyFinding {
  resourceId: string;
}

export function policyPrecheck(
  read: Parameters<typeof checkPolicyRestrictions>[0],
  arm: { get(id: string): Promise<Record<string, unknown> | null> },
) {
  return async (writes: readonly PlannedWrite[]) => {
    for (const { target, kind } of writes)
      if (targetKinds.get(kind) !== (target?.kind ?? null))
        throw new Error(
          "Policy check requires the planned target for this write.",
        );
    const findings: ResourcePolicyFinding[] = (
      await boundedMap(writes, precheckConcurrency, async (write) => {
        const { resourceId, target } = write;
        const live = await arm.get(resourceId);
        const result = await checkPolicyRestrictions(
          read,
          resourceId,
          live,
          target ? { method: "PUT", target } : { method: "DELETE" },
        );
        return result.map((finding) => ({ ...finding, resourceId }));
      })
    ).flat();
    return {
      findings,
      blocked: findings.some((f) =>
        ["deny", "denyaction"].includes(f.effect.toLowerCase()),
      ),
    };
  };
}

/** The waivers name the finding keys they let through for these findings. */
export function policyGate(
  check: ReturnType<typeof policyPrecheck>,
  waivers?: (
    context: PrecheckContext,
    findings: readonly ResourcePolicyFinding[],
  ) => Promise<Set<string>>,
): DeploymentPrecheck {
  return async (writes, context) => {
    const result = await check(writes);
    // Stage 1 also records which waivers still match the reported findings.
    if (!result.blocked && (context.stage !== "commit" || !waivers))
      return null;
    const waived = waivers && (await waivers(context, result.findings));
    if (!result.blocked) return null;
    if (waived && !writes.some((w) => w.reviewedDrift)) {
      const denied = result.findings.filter((f) => blockingEffect(f.effect));
      if (denied.length && denied.every((f) => waived.has(findingKey(f))))
        return null;
    }
    return "Azure Policy denies a planned write.";
  };
}
