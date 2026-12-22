import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { armSecurityRules, type WriteState } from "@nsgfw/engine";
import type { ObservedNsg } from "@nsgfw/model/inventory";
import type { ArmBaseline, ArmTarget } from "@nsgfw/model/environments";

export interface PrecheckResource {
  reviewedDrift?: import("@nsgfw/model/deployments").DriftDifference[];
  /** Azure differences that the Change set adopts; nothing else may differ. */
  adoptedDrift?: import("@nsgfw/model/deployments").DriftDifference[];
  /** Terraform Drift that the committer confirmed: the hash of its finding. */
  confirmedDrift?: {
    checkpoint: unknown;
    baseline: ArmBaseline | null;
    hash: string;
  };
  resourceId: string;
  environmentId: string;
  region: string | null;
  kind: string;
  previous: ArmBaseline | null;
  target: ArmTarget | null;
  related?: { resourceId: string; previous: ArmBaseline | null };
  /** Stage 2 of a Commit of the tool that only closes traffic: this write
   * carries nothing but closing changes either, so Drift fails it on its own
   * and Azure decides about its policies (ADR 0022). */
  closesOnly?: true;
}

export type PrecheckContext =
  | {
      stage: "commit";
      setId: string;
      revision: number;
      baseVersion: number;
      /** The waivers whose digest the Commit compares in its transaction. */
      waivers: readonly { id: string; keys: readonly string[] }[];
    }
  | { stage: "deployment"; version: number; environmentId: string };

export type DeploymentPrecheck = (
  resources: PrecheckResource[],
  context: PrecheckContext,
) => Promise<string | null>;

export function importedBaseline(
  snapshot: ObservedNsg,
): Extract<ArmBaseline, { kind: "adoptedNsg" }> {
  return {
    kind: "adoptedNsg",
    rules: snapshot.rules,
    ...(snapshot.recoveryMarkers && {
      recoveryMarkers: snapshot.recoveryMarkers,
    }),
    subnetIds: snapshot.subnetIds,
    nicIds: snapshot.nicIds,
  };
}

export function deployedBaseline(
  state: ArmTarget | null,
  value:
    | (WriteState["nsgs"][number] & { importBaseline?: ArmBaseline })
    | WriteState["subnets"][number]
    | null,
): ArmBaseline | null {
  if (state || !value) return state;
  return "managedNsgId" in value
    ? (value.importBaseline ?? {
        kind: "adoptedNsg",
        rules: armSecurityRules(value),
      })
    : { kind: "subnet", nsgId: value.nsgId };
}

/** The API role can read the published scope tree and Environment verification. */
export async function verifiedPrecheckScopes(
  db: Kysely<Database>,
  tenant: string,
) {
  const { rows } = await sql<{
    subscription: string;
    env: string;
  }>`select s.name subscription,e.id env from access_scope s join environment e
    on e.tenant_id=s.tenant_id and s.parent='environment:'||e.id
    where s.tenant_id=${tenant} and s.kind='subscription' and e.inventory='verified'`.execute(
    db,
  );
  return new Map(rows.map((row) => [row.subscription, row.env]));
}
