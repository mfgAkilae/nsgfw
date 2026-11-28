import { evaluateToolPaths } from "./expiry-paths.js";
import type { Flow } from "./evaluate.js";
import type { RuleBase } from "@nsgfw/model";
import {
  createTranslationSnapshot,
  translateIncremental,
  type TranslationSnapshot,
} from "./incremental.js";
import { TranslationValidationError } from "./limits.js";
import {
  planWrites,
  versionWriteState,
  WriteOrderError,
  type WriteState,
} from "./write-plan.js";
import type {
  InventoryVnet,
  InventorySubnet,
  PlacementInventory,
} from "./types.js";

export interface PreviewEdit {
  revision: number;
  kind: "rule" | "addresses" | "services" | "serviceGroups" | "zone";
  verb: "create" | "edit" | "move" | "delete";
  id: string;
  name: string;
  pins?: {
    subnet?: InventorySubnet;
    vnet?: InventoryVnet;
    applicationGatewayV2?: boolean;
  };
}
export interface DraftInput {
  toolPaths: { reviewKey: string; paths: readonly Flow[] };
  baseline: RuleBase;
  candidate: RuleBase;
  candidateInventory?: PlacementInventory;
  stored: Pick<
    TranslationSnapshot,
    "inventory" | "nsgs" | "usage" | "placements"
  > | null;
  deployed: WriteState;
  observedVnets: readonly InventoryVnet[];
  edits: PreviewEdit[];
}

/** Persist this identifier with the generated Rules. Change it when translation semantics change. */
export const engineVersion = "1.0.0";

export function translateDraft(input: DraftInput) {
  const { baseline, candidate, edits } = input;
  // Installations predating persisted translations contain the genesis Version.
  const previous = input.stored
    ? { base: baseline, ...input.stored }
    : createTranslationSnapshot(baseline, {
        applicationGatewayV2SubnetIds: [],
        outsideZonePrefixes: [],
      });
  const moved = edits.filter((e) => e.verb === "move").map((e) => e.id);
  const translated = translateIncremental(
    previous,
    candidate,
    input.candidateInventory ?? previous.inventory,
    moved,
  );
  return { ...translated, previous };
}

export function computeDraftPreview(
  input: DraftInput,
  translated?: ReturnType<typeof translateDraft>,
) {
  const { edits, deployed, observedVnets } = input;
  try {
    const { snapshot, preview, previous } = translated ?? translateDraft(input);
    const target = versionWriteState(snapshot);
    const subnets = new Map(
      deployed.subnets.map((s) => [s.subnetId.toLowerCase(), s]),
    );
    const policies = new Set(
      deployed.nsgs.map((n) => n.managedNsgId.toLowerCase()),
    );
    const missing = new Set<string>();
    for (const targetSubnet of target.subnets) {
      const current = subnets.get(targetSubnet.subnetId.toLowerCase());
      if (!current) missing.add(targetSubnet.subnetId);
      else if (current.nsgId && !policies.has(current.nsgId.toLowerCase()))
        missing.add(current.nsgId);
    }
    if (missing.size)
      return {
        status: "blocked",
        reason: "missingDeployedState",
        resources: [...missing].sort(),
        edits,
        preview,
      } as const;
    try {
      const plan = planWrites(deployed, target, {
        pinnedVnets: snapshot.inventory.vnets ?? [],
        observedVnets,
      });
      const toolPaths = {
        reviewKey: input.toolPaths.reviewKey,
        ...evaluateToolPaths(
          input.stored || !input.baseline.zones.length ? previous : null,
          snapshot,
          input.toolPaths.paths,
        ),
      };
      return { status: "ready", edits, preview, plan, toolPaths } as const;
    } catch (e) {
      if (e instanceof WriteOrderError)
        return {
          status: "blocked",
          reason: e.code,
          cycle: e.cycle,
          edits,
          preview,
        } as const;
      throw e;
    }
  } catch (e) {
    if (e instanceof TranslationValidationError)
      return {
        status: "blocked",
        reason: "validation",
        findings: e.findings,
        edits,
      } as const;
    throw e;
  }
}
export type DraftPreview =
  | ReturnType<typeof computeDraftPreview>
  | { status: "blocked"; reason: "invalidInputs"; edits: PreviewEdit[] };
export function previewSummary(artifact: DraftPreview) {
  return {
    status: artifact.status,
    edits: artifact.edits.length,
    nsgs: "preview" in artifact ? artifact.preview.nsgs.length : null,
    ...(artifact.status === "ready" && {
      toolPaths: {
        ...artifact.toolPaths,
        results: artifact.toolPaths.results.filter((r) => r.status !== "safe"),
      },
    }),
    steps: artifact.status === "ready" ? artifact.plan.steps.length : null,
    reason: artifact.status === "blocked" ? artifact.reason : null,
    limits:
      artifact.status === "blocked" && artifact.reason === "validation"
        ? artifact.findings.filter((f) => f.severity === "error")
        : [],
  };
}
export type PreviewSummary = ReturnType<typeof previewSummary>;
