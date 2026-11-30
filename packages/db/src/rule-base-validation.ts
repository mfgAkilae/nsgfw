import {
  ruleBaseSchema,
  rulesAgainstCatalog,
  type Rule,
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

/** Called only with a replay against the same catalog and internal address space. */
export function parsePreviewRules(
  published: PublishedRuleBase,
  baseline: RuleBase,
  rules: Rule[],
  edit: Rule | undefined,
): Rule[] {
  const validator = rulesAgainstCatalog(baseline);
  if (!edit || previewBases.get(published)?.base !== baseline)
    return validator.parse(rules);

  const index = rules.indexOf(edit);
  if (index < 0) return validator.parse(rules);
  const parsed = validator.validate([edit]);
  // Let the original schema report all issues with their full-array paths.
  const replacement = parsed.ok && parsed.data[0];
  if (!replacement) return validator.parse(rules);
  const remaining = new Set(baseline.rules);
  for (const [i, rule] of rules.entries()) {
    if (i === index) continue;
    // Every other row must be a distinct member of this validated, frozen base.
    // Its references still resolve. Rule IDs must also be unique across the edit.
    if (!remaining.delete(rule) || rule.id === replacement.id)
      return validator.parse(rules);
  }
  const result = rules.slice();
  result[index] = replacement;
  return result;
}
