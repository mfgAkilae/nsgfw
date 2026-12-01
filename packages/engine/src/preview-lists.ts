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
  nsgs: NsgChange<RuleChange>[];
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
 * support list, is stored once; usage counts cover the changed NSGs. */
export function storedPreview<P extends TranslatedPreview>(
  preview: P,
): StoredPreview<P> {
  const rows = preview.nsgs.flatMap((n) =>
    n.rules.flatMap((c) => [
      ...("before" in c ? [c.before.rule] : []),
      ...("after" in c ? [c.after.rule] : []),
    ]),
  );
  const counts = new Map<string, number>();
  for (const row of rows)
    for (const list of [row.source, row.destination])
      if (list.length >= sharedMinimum) {
        const key = JSON.stringify(list);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
  const lists: string[][] = [];
  const indices = new Map<string, number>();
  const share = (list: readonly string[]): AddressList => {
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
        mapRows(c, (side: LocatedRule) => ({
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

/** Empties the stored lists that none of the visible NSG rows references,
 * so a projected Preview shows no IPs of NSGs its reader cannot see. */
export function visibleAddressLists(
  lists: readonly (readonly string[])[] | undefined,
  nsgs: readonly NsgChange<PreviewRuleChange>[],
) {
  if (!lists) return undefined;
  const used = new Set<number>();
  for (const n of nsgs)
    for (const c of n.rules)
      for (const side of [
        "before" in c ? c.before : undefined,
        "after" in c ? c.after : undefined,
      ])
        for (const list of side
          ? [side.rule.source, side.rule.destination]
          : [])
          if ("list" in list) used.add(list.list);
  return lists.map((list, i) => (used.has(i) ? [...list] : []));
}
