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

/** What an Overwrite writes, as both of its confirmation dialogs show it. */
export function overwriteText(
  item: Pick<
    DriftReport["resources"][number],
    "overwrites" | "flowPreview" | "differences"
  >,
  t: ReturnType<typeof useText>,
) {
  return (
    (item.overwrites && item.overwrites.length > 1
      ? t("driftOverwriteMembers") + "\n" + item.overwrites.join("\n") + "\n"
      : "") +
    driftFlowText(item.flowPreview, t) +
    "\n" +
    (item.differences.some((d) =>
      d.field.startsWith("ipv6ApplicationSecurityGroups/"),
    )
      ? t("driftIpv6Leave") + "\n"
      : "") +
    item.differences
      .map((d) => d.field + ": " + d.azure + " → " + d.deployed)
      .join("\n")
  );
}
