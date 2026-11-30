import {
  ruleBaseSchema,
  rulesAgainstCatalog,
  type RuleBase,
} from "@nsgfw/model";
import {
  freezeRuleBaseValue,
  isRetainedRuleBase,
  type PublishedRuleBase,
} from "./published-rule-base.js";

const catalogs = new WeakMap<
  PublishedRuleBase,
  ReturnType<typeof rulesAgainstCatalog> | undefined
>();

export function publishedCatalogRules(base: PublishedRuleBase) {
  if (!isRetainedRuleBase(base)) return;
  if (!catalogs.has(base)) {
    const result = ruleBaseSchema.safeParse({ ...base, rules: [] });
    // Historical or corrupt catalogs still use the full validator, including
    // its original issue ordering when both the Rule and catalog are invalid.
    catalogs.set(
      base,
      result.success ? rulesAgainstCatalog(result.data) : undefined,
    );
  }
  return catalogs.get(base);
}

const previewBases = new WeakMap<
  PublishedRuleBase,
  { space: string; base: RuleBase }
>();

export function previewRuleBase(
  base: PublishedRuleBase,
  internalAddressSpace: readonly string[] | null | undefined,
) {
  const input = {
    ...base,
    internalAddressSpace: internalAddressSpace ?? undefined,
  };
  if (!isRetainedRuleBase(base)) return ruleBaseSchema.parse(input);
  // The Rule Base marker and translation are independently read. Include the
  // exact setting value so pending, legacy and restored data cannot alias.
  const space = JSON.stringify(internalAddressSpace ?? null);
  const previous = previewBases.get(base);
  if (previous?.space === space) return previous.base;
  const parsed = ruleBaseSchema.parse(input);
  freezeRuleBaseValue(parsed);
  previewBases.set(base, { space, base: parsed });
  return parsed;
}
