import { sql } from "kysely";
import { armSecurityRules, type PlanPolicy } from "@nsgfw/engine";
import type { ArmBaseline } from "@nsgfw/model/environments";

export type DeployedArmCheckpoint =
  ArmBaseline | { kind: "legacyNsg"; policy: PlanPolicy };

// Keep the stored payload as the checkpoint identity. Older NSGs need the
// engine's rule conversion before ARM comparison, but their policy remains
// directly comparable in SQL.
export const deployedArmCheckpoint = sql`coalesce(s.arm_state,
  case s.kind
    when 'subnet' then jsonb_build_object('kind','subnet','nsgId',s.value->'nsgId')
    when 'nsg' then jsonb_build_object('kind','legacyNsg','policy',s.value)
  end)`;

export const managedDeployedResource = sql`coalesce(s.value->>'managed','true')<>'false'`;

export function armBaseline(
  checkpoint: DeployedArmCheckpoint | null,
): ArmBaseline | null {
  return checkpoint?.kind === "legacyNsg"
    ? { kind: "adoptedNsg", rules: armSecurityRules(checkpoint.policy) }
    : checkpoint;
}
