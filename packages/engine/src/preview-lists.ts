import type { PolicyRow } from "./flow-space.js";
import type { LocatedRule, RuleChange } from "./preview.js";

/** An address list of a Preview row, or the index of a list the Preview
 * stores once in `addressLists` (issue 238). */
export type AddressList = readonly string[] | { list: number };
export type PreviewRow = Omit<PolicyRow, "source" | "destination"> & {
  source: AddressList;
  destination: AddressList;
};
interface PreviewLocatedRule {
  direction: LocatedRule["direction"];
  rule: PreviewRow;
}
export type PreviewRuleChange =
  | { kind: "added"; after: PreviewLocatedRule }
  | { kind: "removed"; before: PreviewLocatedRule }
  | {
      kind: "changed" | "renumbered";
      before: PreviewLocatedRule;
      after: PreviewLocatedRule;
    };
interface NsgChange<R> {
  managedNsgId: string;
  kind: "added" | "removed" | "changed";
  rules: R[];
}
interface TranslatedPreview {
  nsgs: readonly NsgChange<RuleChange | PreviewRuleChange>[];
  addressLists?: readonly (readonly string[])[];
  associations: readonly {
    before?: { managedNsgId: string };
    after?: { managedNsgId: string };
  }[];
  usage: readonly { managedNsgId: string }[];
}
export type StoredPreview<P extends TranslatedPreview> = Omit<P, "nsgs"> & {
  nsgs: NsgChange<PreviewRuleChange>[];
  addressLists?: string[][];
};

// Below this length a list costs about as much as its reference.
const sharedMinimum = 32;

function ruleRows(nsgs: readonly NsgChange<RuleChange | PreviewRuleChange>[]) {
  return nsgs.flatMap((n) =>
    n.rules.flatMap((c) => [
      ...("before" in c ? [c.before.rule] : []),
      ...("after" in c ? [c.after.rule] : []),
    ]),
  );
}

function mapRows<A, B>(
  change: { kind: string; before?: A; after?: A },
  f: (side: A) => B,
) {
  return {
    ...change,
    ...(change.before && { before: f(change.before) }),
    ...(change.after && { after: f(change.after) }),
  };
}

/** The Preview as the artifact stores it: an address list that several NSG
 * rows repeat, such as the IPs of a Managed ASG that NSGs without ASG
 * support list, is stored once; usage counts cover the changed NSGs.
 * A stored Preview comes back unchanged, and one stored before issue 238
 * comes back as computeDraftPreview stores it now. */
export function storedPreview<P extends TranslatedPreview>(
  preview: P,
): StoredPreview<P> {
  const counts = new Map<string, number>();
  for (const row of ruleRows(preview.nsgs))
    for (const list of [row.source, row.destination])
      if (!("list" in list) && list.length >= sharedMinimum) {
        const key = JSON.stringify(list);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
  const lists = (preview.addressLists ?? []).map((list) => [...list]);
  const indices = new Map(lists.map((list, i) => [JSON.stringify(list), i]));
  const share = (list: AddressList): AddressList => {
    if ("list" in list) {
      addressList(list, preview.addressLists);
      return list;
    }
    const key = JSON.stringify(list);
    if ((counts.get(key) ?? 0) < 2) return list;
    let index = indices.get(key);
    if (index === undefined) {
      index = lists.push([...list]) - 1;
      indices.set(key, index);
    }
    return { list: index };
  };
  const nsgs = preview.nsgs.map((n) => ({
    ...n,
    rules: n.rules.map(
      (c) =>
        mapRows(c, (side: LocatedRule | PreviewLocatedRule) => ({
          ...side,
          rule: {
            ...side.rule,
            source: share(side.rule.source),
            destination: share(side.rule.destination),
          },
        })) as PreviewRuleChange,
    ),
  }));
  const changed = new Set(
    [
      ...preview.nsgs,
      ...preview.associations.flatMap((a) => [
        ...(a.before ? [a.before] : []),
        ...(a.after ? [a.after] : []),
      ]),
    ].map((n) => n.managedNsgId.toLowerCase()),
  );
  return {
    ...preview,
    nsgs,
    usage: preview.usage.filter((u) =>
      changed.has(u.managedNsgId.toLowerCase()),
    ),
    ...(lists.length && { addressLists: lists }),
  };
}

export function addressList(
  list: AddressList,
  lists: readonly (readonly string[])[] | undefined,
): readonly string[] {
  if (!("list" in list)) return list;
  const shared = lists?.[list.list];
  if (!shared)
    throw new Error("Missing Preview address list " + String(list.list));
  return shared;
}

/** The NSG part of a stored Preview with every address list in its row. */
export function expandPreviewNsgs(preview: {
  nsgs: readonly NsgChange<PreviewRuleChange>[];
  addressLists?: readonly (readonly string[])[];
}): NsgChange<RuleChange>[] {
  return preview.nsgs.map((n) => ({
    ...n,
    rules: n.rules.map(
      (c) =>
        mapRows(c, (side: PreviewLocatedRule) => ({
          ...side,
          rule: {
            ...side.rule,
            source: addressList(side.rule.source, preview.addressLists),
            destination: addressList(
              side.rule.destination,
              preview.addressLists,
            ),
          },
        })) as RuleChange,
    ),
  }));
}

/** The visible NSG rows with the stored lists they reference at least
 * twice, numbered in the order the rows use them; a list they reference once
 * goes back into its row. A projected Preview shows neither the IPs of NSGs
 * its reader cannot see, nor how many lists those NSGs hold, nor whether
 * they share a list with a visible row. */
export function visibleAddressLists(
  lists: readonly (readonly string[])[] | undefined,
  nsgs: readonly NsgChange<PreviewRuleChange>[],
): { nsgs: NsgChange<PreviewRuleChange>[]; addressLists?: string[][] } {
  const uses = new Map<number, number>();
  for (const row of ruleRows(nsgs))
    for (const list of [row.source, row.destination])
      if ("list" in list) uses.set(list.list, (uses.get(list.list) ?? 0) + 1);
  const kept: string[][] = [];
  const numbers = new Map<number, number>();
  const renumber = (list: AddressList): AddressList => {
    if (!("list" in list)) return list;
    if ((uses.get(list.list) ?? 0) < 2) return addressList(list, lists);
    let index = numbers.get(list.list);
    if (index === undefined) {
      index = kept.push([...addressList(list, lists)]) - 1;
      numbers.set(list.list, index);
    }
    return { list: index };
  };
  const visible = nsgs.map((n) => ({
    ...n,
    rules: n.rules.map(
      (c) =>
        mapRows(c, (side: PreviewLocatedRule) => ({
          ...side,
          rule: {
            ...side.rule,
            source: renumber(side.rule.source),
            destination: renumber(side.rule.destination),
          },
        })) as PreviewRuleChange,
    ),
  }));
  return { nsgs: visible, ...(kept.length && { addressLists: kept }) };
}
