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

// An inflight write that can change Azure now. A Terraform stage reserves its
// writes when it publishes, but Azure keeps the Deployed state until the pull
// request merges, so Drift stays visible while it waits for a person (ADR
// 0026). The inflight writes of a Version belong to its one active stage.
export const writeInflight = (write: string) =>
  sql`(${sql.ref(write + ".status")}='inflight' and not exists(select from terraform_stage t
    where t.environment_id=${sql.ref(write + ".environment_id")} and t.version=${sql.ref(write + ".version")}
      and t.status in ('publishing','open')))`;

export function armBaseline(
  checkpoint: DeployedArmCheckpoint | null,
): ArmBaseline | null {
  return checkpoint?.kind === "legacyNsg"
    ? { kind: "adoptedNsg", rules: armSecurityRules(checkpoint.policy) }
    : checkpoint;
}
