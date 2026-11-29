import type { DriftReport } from "@nsgfw/model/deployments";
import type { useText } from "./messages.js";
export function driftFlowText(
  preview: DriftReport["resources"][number]["flowPreview"],
  t: ReturnType<typeof useText>,
) {
  if (!preview) return t("driftFlowLimited");
  if (!preview.length) return t("driftFlowSame");
  return [
    t("driftFlowExamples"),
    ...preview.map(
      (p) => t(p.opens ? "driftFlowOpen" : "driftFlowClose") + " · " + p.flow,
    ),
  ].join("\n");
}
