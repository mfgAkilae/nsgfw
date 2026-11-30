import type { PreviewSource } from "@nsgfw/db";
import {
  equalPolicyRules,
  type ComparePolicyRules,
  type PlanPolicy,
} from "@nsgfw/engine";

/** The worker's readers recursively freeze only the snapshots they retain. */
export function previewPolicyComparison() {
  const generations = new WeakMap<
    PreviewSource["resources"],
    WeakMap<NonNullable<PreviewSource["stored"]>, ComparePolicyRules>
  >();
  return ({
    resources,
    stored,
  }: Pick<PreviewSource, "resources" | "stored">) => {
    if (!stored || !Object.isFrozen(stored) || !Object.isFrozen(resources))
      return;
    let versions = generations.get(resources);
    if (!versions) {
      versions = new WeakMap();
      generations.set(resources, versions);
    }
    const cached = versions.get(stored);
    if (cached) return cached;

    // Only these observed objects can acquire a match, and only against an
    // original published policy. Draft compilations and import policies miss.
    const matches = new WeakMap<PlanPolicy, PlanPolicy | null>();
    for (const row of resources)
      if (row.kind === "nsg") matches.set(row.value, null);
    const published = new WeakSet<PlanPolicy>(stored.nsgs);
    const compare: ComparePolicyRules = (observed, desired) => {
      if (matches.get(observed) === desired) return true;
      const equal = equalPolicyRules(observed, desired);
      if (equal && matches.has(observed) && published.has(desired))
        matches.set(observed, desired);
      return equal;
    };
    versions.set(stored, compare);
    return compare;
  };
}
