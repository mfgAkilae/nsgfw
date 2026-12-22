import type { Rule } from "@nsgfw/model";
import type { Folder, FolderLayout } from "./folder-layout.js";
import { replayRules, type Operation } from "./rule-operations.js";

export type AuthoredOperation = Operation & {
  author_id: string;
  author_tenant: string;
  folder_layout?: boolean;
};
export interface DisputedPosition {
  id: string;
  peer: string;
  ours: boolean;
  base: boolean | null;
  theirs: boolean | null;
}
export interface PositionEvidence extends DisputedPosition {
  baseVersion: number;
  theirsVersion: number;
  confirmed?: boolean;
}
export const pairKey = (a: string, b: string) =>
  JSON.stringify(a < b ? [a, b] : [b, a]);

/** Re-anchor the author's placements to surviving base Rules. A move carries
 * position only, so a concurrent edit to that Rule's fields survives. */
export function rebaseRules(
  base: Rule[],
  head: Rule[],
  operations: AuthoredOperation[],
  layout?: {
    base?: FolderLayout;
    ours: FolderLayout;
    head: FolderLayout;
    /** Every Folder of the head, when `head` lacks some or adds the draft's.
     * A stored position counts each header above it, also a removed one. */
    headFolders?: Folder[];
    localMoves?: ReadonlySet<string>;
    memberPlacements?: ReadonlyMap<string, AuthoredOperation> | undefined;
  },
) {
  const ours = replayRules(base, operations);
  const headById = new Map(head.map((rule) => [rule.id, rule]));
  const ownById = new Map(ours.map((rule) => [rule.id, rule]));
  const contents = new Map<string, AuthoredOperation>();
  const placements = new Map<string, AuthoredOperation>();
  for (const op of operations) {
    if (op.verb !== "move") contents.set(op.value.id, op);
    if (op.verb === "create" || op.verb === "move")
      placements.set(op.value.id, op);
  }
  // Folder-only placement can change membership without creating a Rule move.
  // Apply it to the merged order, after replaying the actual draft operations.
  for (const [id, placement] of layout?.memberPlacements ?? []) {
    if (!placements.has(id)) placements.set(id, placement);
  }
  const retained = new Map(headById);
  for (const id of contents.keys()) {
    const value = ownById.get(id);
    if (value) retained.set(id, value);
    else retained.delete(id);
  }
  // Keeping an edit to a Rule deleted by the other Commit restores its place
  // provisionally. The Author still resolves the whole-Rule conflict.
  const inserted = new Set(
    [...retained.keys()].filter((id) => !headById.has(id)),
  );
  const placed = new Set([...placements.keys(), ...inserted]);
  const groups = new Map<string | null, Rule[]>();
  const folderRank = new Map(
    layout?.head.folders.map((folder, index) => [folder.id, index]),
  );
  const landing = new Map<string, string>();
  const lastMember = new Map<string, string>();
  const beforeFolder = new Map<string, string | null>();
  const headFolders = layout?.headFolders ?? layout?.head.folders ?? [];
  let preceding: string | null = null;
  let folderIndex = 0;
  for (const [index, rule] of head.entries()) {
    for (
      let folder = headFolders[folderIndex];
      folder && folder.position - folderIndex <= index;
      folder = headFolders[++folderIndex]
    ) {
      beforeFolder.set(folder.id, preceding);
    }
    if (!retained.has(rule.id) || placed.has(rule.id)) continue;
    preceding = rule.id;
    const parent = layout?.head.membership[rule.id];
    if (parent) lastMember.set(parent, rule.id);
  }
  for (const folder of headFolders.slice(folderIndex))
    beforeFolder.set(folder.id, preceding);

  if (layout?.localMoves?.size) {
    let preceding: string | null = null;
    let open = 0;
    for (const [index, rule] of ours.entries()) {
      for (
        let folder = layout.ours.folders[open];
        folder && folder.position - open <= index;
        folder = layout.ours.folders[++open]
      ) {
        if (layout.localMoves.has(folder.id))
          beforeFolder.set(folder.id, preceding);
      }
      if (retained.has(rule.id) && !placed.has(rule.id)) preceding = rule.id;
    }
    for (const folder of layout.ours.folders.slice(open))
      if (layout.localMoves.has(folder.id))
        beforeFolder.set(folder.id, preceding);
  }
  const ownAnchor = new Map<string, string>();
  let anchor: string | null = null;
  for (const rule of ours) {
    const value = retained.get(rule.id);
    if (!value) continue;
    if (!placed.has(rule.id)) {
      anchor = rule.id;
      const folder = layout?.head.membership[rule.id];
      if (folder && layout.ours.membership[rule.id] === folder)
        ownAnchor.set(folder, rule.id);
      continue;
    }
    const folder = layout?.ours.membership[rule.id];
    const target = folder && folderRank.has(folder) ? folder : undefined;
    const anchorFolder = anchor && layout?.head.membership[anchor];
    const after = target
      ? (ownAnchor.get(target) ?? beforeFolder.get(target) ?? null)
      : anchorFolder && folderRank.has(anchorFolder)
        ? (lastMember.get(anchorFolder) ?? anchor)
        : anchor;
    if (target) landing.set(rule.id, target);
    const group = groups.get(after) ?? [];
    group.push(value);
    groups.set(after, group);
    const placement = placements.get(rule.id);
    if (placement && layout)
      placements.set(rule.id, {
        ...placement,
        placement_folder_id: target ?? "",
        placement_folder_lost:
          !!(folder && !target) || placement.placement_folder_lost || null,
      });
  }
  // Placements outside every Folder can share a gap with new members of several
  // Folders. New members of the preceding Rule's own Folder come first, and a
  // Folder that continues below the gap comes last. A Folder whose members are
  // all new keeps its place in the draft relative to the outside placements.
  const following = (id: string | null) => {
    const own = id === null ? undefined : layout?.head.membership[id];
    let outside = -1;
    return (groups.get(id) ?? [])
      .map((rule) => {
        const folder = landing.get(rule.id);
        if (!folder) return { rule, rank: outside };
        if (folder === own) return { rule, rank: -2 };
        const rank = folderRank.get(folder) ?? 0;
        if (lastMember.has(folder))
          return { rule, rank: folderRank.size + rank };
        outside = rank + 0.5;
        return { rule, rank };
      })
      .toSorted((left, right) => left.rank - right.rank)
      .map(({ rule }) => rule);
  };
  const rules = following(null);
  for (const row of head) {
    const value = retained.get(row.id);
    if (!value || placed.has(row.id)) continue;
    rules.push(value);
    for (const after of following(row.id)) rules.push(after);
  }

  let merged = rules;
  for (const folder of layout?.localMoves ?? []) {
    // A concurrent placement can introduce a new member of the Folder.
    // Carry it with the moved block and retain its order among remote peers.
    // A member that the draft took out of the Folder stays where it is.
    const owner = [...placements.values()].find(
      (op) => op.placement_folder_id === folder,
    );
    if (!owner || !layout) continue;
    const extra = head.filter(
      (rule) =>
        layout.head.membership[rule.id] === folder &&
        retained.has(rule.id) &&
        !placed.has(rule.id) &&
        (layout.base?.membership[rule.id] !== folder ||
          layout.ours.membership[rule.id] === folder),
    );
    if (!extra.length) continue;
    const ids = new Set(extra.map((rule) => rule.id));
    merged = merged.filter((rule) => !ids.has(rule.id));
    const groupEnd = merged.findLastIndex(
      (rule) => placements.get(rule.id)?.placement_folder_id === folder,
    );
    merged.splice(
      groupEnd + 1,
      0,
      ...extra.map((rule) => retained.get(rule.id) ?? rule),
    );
    for (const rule of extra) {
      placed.add(rule.id);
      placements.set(rule.id, { ...owner, verb: "move", value: rule });
    }
  }
  const normalized = normalizeRules(head, merged, contents, placements);
  return { ours, rules: merged, normalized, placed };
}

export function normalizeRules(
  head: Rule[],
  rules: Rule[],
  contents: Map<string, AuthoredOperation>,
  placements: Map<string, AuthoredOperation>,
) {
  const headById = new Map(head.map((r) => [r.id, r]));
  const retained = new Set(rules.map((r) => r.id));
  // Replay the normalized operations on the new base. Insert/move rows in
  // their final order so every preceding anchor already exists when used.
  const normalized: AuthoredOperation[] = [];
  for (const [id, op] of contents) {
    const value = headById.get(id);
    if (!retained.has(id))
      normalized.push({
        ...op,
        verb: "delete",
        value: value ?? op.value,
        previous_id: null,
        next_id: null,
      });
  }
  for (const [index, value] of rules.entries()) {
    const content = contents.get(value.id),
      placement = placements.get(value.id);
    const neighbours = {
      previous_id: rules[index - 1]?.id ?? null,
      next_id: rules[index + 1]?.id ?? null,
    };
    if (!headById.has(value.id)) {
      const author = content ?? placement;
      if (author)
        normalized.push({
          ...author,
          ...neighbours,
          ...(placement?.placement_folder_id !== undefined && {
            placement_folder_id: placement.placement_folder_id,
            placement_folder_lost: placement.placement_folder_lost ?? null,
          }),
          verb: "create",
          value,
        });
      continue;
    }
    if (content)
      normalized.push({ ...content, ...neighbours, verb: "edit", value });
    if (placement)
      normalized.push({ ...placement, ...neighbours, verb: "move", value });
  }
  return normalized;
}

/** Keep order evidence independent of fields: a whole-entity resolution may
 * change the actions or Coverage of either member of a disputed pair. */
export function disputedPositions(
  ours: readonly Rule[],
  merged: readonly Rule[],
  placed: ReadonlySet<string>,
  concurrent?: { base: Rule[]; head: Rule[]; moved: Set<string> },
  unresolvedRules: ReadonlySet<string> = new Set(),
): DisputedPosition[] {
  const original = new Map(ours.map((rule, index) => [rule.id, index]));
  const indices = (rules: Rule[]) => new Map(rules.map((r, i) => [r.id, i]));
  const base = indices(concurrent?.base ?? []),
    head = indices(concurrent?.head ?? []);
  const compared = new Set<string>(),
    result: DisputedPosition[] = [];
  for (const [i, a] of merged.entries()) {
    const old = original.get(a.id);
    if (!placed.has(a.id) || old === undefined) continue;
    const baseA = base.get(a.id),
      headA = head.get(a.id);
    for (const [j, b] of merged.entries()) {
      const prior = original.get(b.id);
      if (a.id === b.id || prior === undefined) continue;
      if (
        !unresolvedRules.has(a.id) &&
        !unresolvedRules.has(b.id) &&
        (!a.enabled || !b.enabled || a.action === b.action)
      )
        continue;
      const above = old < prior;
      const baseB = base.get(b.id),
        headB = head.get(b.id);
      const before =
        baseA === undefined || baseB === undefined ? null : baseA < baseB;
      const published =
        headA === undefined || headB === undefined ? null : headA < headB;
      // Either member can carry the published move which our anchor masks.
      const masked =
        before !== null &&
        published !== null &&
        before !== published &&
        published !== above &&
        (concurrent?.moved.has(a.id) || concurrent?.moved.has(b.id));
      const mergedAbove = i < j;
      if (above === mergedAbove && !masked) continue;
      const key = pairKey(a.id, b.id);
      if (compared.has(key)) continue;
      compared.add(key);
      result.push({
        id: a.id,
        peer: b.id,
        ours: above,
        base: before,
        theirs: published,
      });
    }
  }
  return result;
}

export function interactingPositions<T extends DisputedPosition>(
  positions: T[],
  rules: readonly Rule[],
  placed: ReadonlySet<string>,
  overlaps: (a: string, b: string) => unknown,
) {
  const byId = new Map(rules.map((rule, index) => [rule.id, { rule, index }]));
  return positions.flatMap((position) => {
    const a = byId.get(position.id),
      b = byId.get(position.peer);
    if (
      !placed.has(position.id) ||
      !a?.rule.enabled ||
      !b?.rule.enabled ||
      a.rule.action === b.rule.action ||
      !overlaps(position.id, position.peer)
    )
      return [];
    return [{ position, above: a.index < b.index }];
  });
}
