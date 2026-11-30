import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import type { Rule } from "@nsgfw/model";
import { versionEntities } from "./version-values.js";
import type { Database } from "./index.js";
import {
  replayRules,
  ruleOperation,
  type Operation,
} from "./rule-operations.js";

export interface Folder {
  id: string;
  name: string;
  position: number;
}
export interface FolderLayout {
  folders: Folder[];
  membership: Record<string, string>;
}
export type FolderTarget = { kind: "folder" | "rule"; id: string };
export type FolderEdit = { token: string; verb: "folder" } & (
  | { action: "create"; name: string; before?: FolderTarget }
  | { action: "rename"; id: string; name: string }
  | { action: "remove"; id: string }
  | { action: "move"; id: string; before?: FolderTarget }
  | {
      action: "place";
      ids: string[];
      folderId: string | null;
      before?: FolderTarget;
    }
);
type Entry = FolderTarget;
export interface FolderOperation {
  revision: number;
  folder_id: string;
  name: string;
  verb: "create" | "edit" | "move" | "delete";
  layout: FolderLayout | null;
  members: string[];
  author_id: string;
}
export function folderOperations(
  db: Kysely<Database>,
  setId?: string,
  revision?: number,
  { everyLayout = false } = {},
) {
  const layout = everyLayout
    ? sql`layout`
    : sql`case when revision=max(revision) over () then layout end`;
  return setId
    ? sql<FolderOperation>`select revision,folder_id,name,verb,members,author_id,
        ${layout} as layout
        from (
          select * from folder_operation where set_id=${setId}
          ${
            revision === undefined
              ? sql``
              : sql`and revision<=${revision}
            union all select (jsonb_populate_record(null::folder_operation,operation)).*
            from superseded_operation where set_id=${setId} and kind='folder'
              and revision<=${revision} and superseded_at_revision>${revision}`
          }
        ) versions order by revision`
        .execute(db)
        .then(({ rows }) => rows)
    : Promise.resolve([]);
}

export async function versionFolders(
  db: Kysely<Database>,
  version: number,
): Promise<FolderLayout> {
  const rows = await versionEntities(db, version)
    .where(
      sql<boolean>`(kind='folder' or (kind='placement' and value->>'folderId' is not null))`,
    )
    .execute();
  return {
    folders: rows
      .flatMap((row) => (row.kind === "folder" ? [row.value] : []))
      .sort((a, b) => a.position - b.position),
    membership: Object.fromEntries(
      rows.flatMap((row) =>
        row.kind === "placement" && row.value.folderId
          ? [[row.id, row.value.folderId]]
          : [],
      ),
    ),
  };
}

function entries(layout: FolderLayout, rules: Rule[]): Entry[] {
  const result: Entry[] = [];
  const folders = layout.folders.values();
  let folder = folders.next().value;
  for (const rule of rules) {
    while (folder && folder.position <= result.length) {
      result.push({ kind: "folder", id: folder.id });
      folder = folders.next().value;
    }
    result.push({ kind: "rule", id: rule.id });
  }
  while (folder) {
    result.push({ kind: "folder", id: folder.id });
    folder = folders.next().value;
  }
  return result;
}

function positioned(
  rows: Entry[],
  folders: Map<string, Folder>,
  membership: Record<string, string>,
): FolderLayout {
  return {
    folders: rows.flatMap((row, position) => {
      const folder = row.kind === "folder" && folders.get(row.id);
      return folder ? [{ ...folder, position }] : [];
    }),
    membership,
  };
}

// Rule-only clients continue writing the original operation stream. Infer
// membership for insertions inside a run and retain empty headers at their gap.
export function materializeFolders(
  base: { rules: Rule[]; layout: FolderLayout },
  rules: Rule[],
  operations: (Operation & {
    revision: number;
    placement_folder_id?: string | null;
  })[],
  last?: FolderOperation,
): FolderLayout {
  const layout = last?.layout ?? base.layout;
  if (!layout.folders.length) return layout;
  const cutoff = last?.revision ?? 0;
  const later = operations.filter((op) => op.revision > cutoff);
  if (!later.some((op) => op.verb !== "edit")) return layout;
  const original = last
    ? replayRules(
        base.rules,
        operations.filter((op) => op.revision <= cutoff),
      )
    : base.rules;
  const membership = new Map(Object.entries(layout.membership));
  const available = new Set(layout.folders.map((folder) => folder.id));
  for (const op of later) {
    const id = op.value.id;
    if (op.verb === "delete") membership.delete(id);
    if (op.verb !== "create" && op.verb !== "move") continue;
    // A supplied target records membership even at the end of a run.
    // An empty string denotes a deliberate placement outside any Folder.
    if (op.placement_folder_id != null) {
      if (available.has(op.placement_folder_id))
        membership.set(id, op.placement_folder_id);
      else membership.delete(id);
      continue;
    }
    const left = op.previous_id && membership.get(op.previous_id);
    const right = op.next_id && membership.get(op.next_id);
    membership.delete(id);
    if (left && left === right) membership.set(id, left);
  }
  const starts = new Map<string, number>();
  const ends = new Map<string, number>();
  for (const [index, rule] of rules.entries()) {
    const id = membership.get(rule.id);
    if (!id) continue;
    if (!starts.has(id)) starts.set(id, index);
    ends.set(id, index);
  }
  // A bulk move stores neighbours from the resulting order. Its first and last
  // members can be linked via one another before either membership is known.
  for (const [id, start] of starts) {
    const end = ends.get(id) ?? start;
    for (const rule of rules.slice(start, end)) {
      if (!membership.has(rule.id)) membership.set(rule.id, id);
    }
  }
  const moved = new Set(
    later.filter((op) => op.verb === "move").map((op) => op.value.id),
  );
  const indices = new Map(rules.map((rule, index) => [rule.id, index]));
  let gap = 0;
  let priorMembership: string | undefined;
  const gaps = new Map<string, number>();
  for (const row of entries(layout, original)) {
    if (row.kind === "folder") {
      const priorEnd = priorMembership && ends.get(priorMembership);
      if (typeof priorEnd === "number") gap = Math.max(gap, priorEnd + 1);
      gaps.set(row.id, gap);
    } else {
      priorMembership = Object.hasOwn(layout.membership, row.id)
        ? layout.membership[row.id]
        : undefined;
      const index = indices.get(row.id);
      if (index !== undefined && !moved.has(row.id)) gap = index + 1;
    }
  }
  const headers = new Map<number, Entry[]>();
  for (const folder of layout.folders) {
    let at = starts.get(folder.id) ?? gaps.get(folder.id) ?? 0;
    // Empty Folders must stay outside another Folder's contiguous run.
    const prior = rules[at - 1];
    const enclosing = prior && membership.get(prior.id);
    for (
      let rule = rules[at];
      enclosing && rule && membership.get(rule.id) === enclosing;
      rule = rules[++at]
    ) {
      // Keep the header after the entire run.
    }
    const group = headers.get(at) ?? [];
    const header: Entry = { kind: "folder", id: folder.id };
    // Two headers can share a Rule gap after a bulk move. Empty headers
    // must precede the occupied header so it still opens its own run.
    const occupied = group.findIndex((row) => starts.has(row.id));
    group.splice(
      !starts.has(folder.id) && occupied >= 0 ? occupied : group.length,
      0,
      header,
    );
    headers.set(at, group);
  }
  const rows = rules.flatMap((rule, index): Entry[] => [
    ...(headers.get(index) ?? []),
    { kind: "rule", id: rule.id },
  ]);
  rows.push(...(headers.get(rules.length) ?? []));
  return positioned(
    rows,
    new Map(layout.folders.map((folder) => [folder.id, folder])),
    Object.fromEntries(membership),
  );
}

export function projectFolders(
  layout: FolderLayout,
  rules: Rule[],
  visible: Set<string>,
) {
  if (!layout.folders.length) return layout;
  const members = new Set(Object.values(layout.membership));
  const visibleMembership = Object.fromEntries(
    Object.entries(layout.membership).filter(([id]) => visible.has(id)),
  );
  const visibleFolders = new Set(Object.values(visibleMembership));
  return positioned(
    entries(layout, rules).filter((row) =>
      row.kind === "rule"
        ? visible.has(row.id)
        : !members.has(row.id) || visibleFolders.has(row.id),
    ),
    new Map(layout.folders.map((folder) => [folder.id, folder])),
    visibleMembership,
  );
}

export async function planFolderEdit(
  db: Kysely<Database>,
  layout: FolderLayout,
  rules: Rule[],
  edit: FolderEdit,
  visible: Set<string>,
) {
  const folders = new Map(layout.folders.map((folder) => [folder.id, folder]));
  const projected = new Set(
    projectFolders(layout, rules, visible).folders.map(({ id }) => id),
  );
  const original = entries(layout, rules);
  let rows = [...original];
  const membership = new Map(Object.entries(layout.membership));
  let id =
    edit.action === "create"
      ? null
      : edit.action === "place"
        ? edit.folderId
        : edit.id;
  const folder = id === null ? undefined : folders.get(id);
  if (
    id !== null &&
    edit.action !== "create" &&
    (!folder || !projected.has(id))
  )
    return { status: 404 } as const;
  const before =
    edit.action === "create" ||
    edit.action === "move" ||
    edit.action === "place"
      ? edit.before
      : undefined;
  if (
    before &&
    !(before.kind === "folder" ? projected : visible).has(before.id)
  )
    return { status: 404 } as const;
  const invalid = {
    status: 422,
    body: { errors: [{ code: "invalidFolder", params: { path: ["folder"] } }] },
  } as const;
  const named = edit.action === "create" || edit.action === "rename";
  const name = named ? edit.name.trim() : (folder?.name ?? "");
  if (
    named &&
    (!name ||
      name.length > 256 ||
      layout.folders.some(
        (item) =>
          item.id !== id && item.name.toLowerCase() === name.toLowerCase(),
      ))
  )
    return invalid;

  if (edit.action === "create") {
    const {
      rows: [generated],
    } = await sql<{
      id: string;
    }>`select nextval('folder_id_seq')::text as id`.execute(db);
    if (!generated) throw new Error("Folder ID allocation failed");
    id = generated.id;
  }
  const selected = new Set(
    edit.action === "place"
      ? edit.ids
      : Object.entries(layout.membership).flatMap(([ruleId, folderId]) =>
          folderId === id ? [ruleId] : [],
        ),
  );
  const moving = rules.filter((rule) => selected.has(rule.id));
  if (
    edit.action === "place" &&
    (moving.length !== selected.size ||
      moving.some((rule) => !visible.has(rule.id)))
  )
    return { status: 404 } as const;
  if (edit.action === "move" && moving.some((rule) => !visible.has(rule.id)))
    return { status: 403 } as const;

  const source = moving[0] && membership.get(moving[0].id);
  const oneSource = moving.every((rule) => membership.get(rule.id) === source);
  function endOfFolder(header: number, folderId: string) {
    let end = header + 1;
    for (
      let row = rows[end];
      row?.kind === "rule" && membership.get(row.id) === folderId;
      row = rows[++end]
    ) {
      // Find the first row outside the contiguous run.
    }
    return end;
  }

  let block: Entry[] = [];
  switch (edit.action) {
    case "rename":
      if (!folder) return { status: 404 } as const;
      folders.set(edit.id, { ...folder, name });
      break;
    case "remove":
      folders.delete(edit.id);
      rows = rows.filter((row) => row.kind !== "folder" || row.id !== edit.id);
      for (const rule of moving) membership.delete(rule.id);
      break;
    case "create":
      if (id === null) throw new Error("Missing allocated Folder ID");
      folders.set(id, { id, name, position: 0 });
      block = [{ kind: "folder", id }];
      break;
    case "move":
      block = rows.filter((row) =>
        row.kind === "folder" ? row.id === id : selected.has(row.id),
      );
      break;
    case "place":
      if (id !== null || before || source || !oneSource)
        block = rows.filter(
          (row) => row.kind === "rule" && selected.has(row.id),
        );
      for (const rule of moving) {
        if (id === null) membership.delete(rule.id);
        else membership.set(rule.id, id);
      }
      break;
  }
  if (block.length) {
    const picked = new Set(block);
    rows = rows.filter((row) => !picked.has(row));
    let at = before
      ? rows.findIndex(
          (row) => row.kind === before.kind && row.id === before.id,
        )
      : rows.length;
    if (at < 0) return invalid;
    if (edit.action === "place" && id !== null) {
      const header = rows.findIndex(
        (row) => row.kind === "folder" && row.id === id,
      );
      const end = endOfFolder(header, id);
      if (!before) at = end;
      if (at <= header || at > end) return invalid;
    } else if (edit.action === "place" && !before && source && oneSource) {
      // Reclassify a prefix or suffix at the same global Rule positions.
      const header = rows.findIndex(
        (row) => row.kind === "folder" && row.id === source,
      );
      const originalHeader = original.findIndex(
        (row) => row.kind === "folder" && row.id === source,
      );
      const end = endOfFolder(header, source);
      const prefix = block.every(
        (row, i) => original[originalHeader + i + 1] === row,
      );
      at = prefix && end > header + 1 ? header : end;
    } else if (before?.kind === "rule") {
      const container = membership.get(before.id);
      if (container)
        at = rows.findIndex(
          (row) => row.kind === "folder" && row.id === container,
        );
    }
    rows.splice(at, 0, ...block);
  }
  const next = positioned(rows, folders, Object.fromEntries(membership));
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  const ordered = rows.flatMap((row) => {
    if (row.kind !== "rule") return [];
    const rule = byId.get(row.id);
    if (!rule) throw new Error("Missing Rule in Folder layout");
    return [rule];
  });
  const orderChanged = ordered.some((rule, i) => rule !== rules[i]);
  const operations = orderChanged
    ? ordered.flatMap((rule, i) =>
        selected.has(rule.id)
          ? [ruleOperation("move", rule, ordered[i - 1], ordered[i + 1])]
          : [],
      )
    : [];
  const affected = new Set(moving.map((rule) => rule.id));
  if (edit.action === "place" && id !== null)
    for (const [ruleId, folderId] of Object.entries(layout.membership))
      if (folderId === id) affected.add(ruleId);
  return {
    next,
    operations,
    changed: orderChanged || !isDeepStrictEqual(next, layout),
    members: [...affected],
    id: id ?? "ungrouped",
    name,
    verb: (
      {
        create: "create",
        rename: "edit",
        remove: "delete",
        move: "move",
        place: "edit",
      } as const
    )[edit.action],
  };
}

export function restoreFolderHeaders(
  source: FolderLayout,
  sourceRules: Rule[],
  rules: Rule[],
  folders: ReadonlyMap<string, Folder>,
  membership: ReadonlyMap<string, string>,
  anchors: ReadonlyMap<string, { layout: FolderLayout; rules: Rule[] }>,
): FolderLayout {
  const positions = new Map(rules.map((rule, index) => [rule.id, index]));
  const first = new Map<string, number>();
  for (const [index, rule] of rules.entries()) {
    const folderId = membership.get(rule.id);
    if (folderId && !first.has(folderId)) first.set(folderId, index);
  }
  const gapByLayout = new Map<FolderLayout, Map<string, number>>();
  function originalGaps(layout: FolderLayout, original: Rule[]) {
    let gaps = gapByLayout.get(layout);
    if (!gaps) {
      gaps = new Map();
      let gap = 0;
      for (const row of entries(layout, original)) {
        if (row.kind === "folder") {
          gaps.set(row.id, gap);
          continue;
        }
        const index = positions.get(row.id);
        if (index !== undefined) gap = index + 1;
      }
      gapByLayout.set(layout, gaps);
    }
    return gaps;
  }
  const gaps = new Map<number, Entry[]>();
  for (const folder of folders.values()) {
    const anchor = anchors.get(folder.id);
    let gap = first.get(folder.id);
    if (gap === undefined) {
      gap =
        originalGaps(
          anchor?.layout ?? source,
          anchor?.rules ?? sourceRules,
        ).get(folder.id) ?? 0;
      const previous = rules[gap - 1];
      const enclosing = previous && membership.get(previous.id);
      for (
        let rule = rules[gap];
        enclosing && rule && membership.get(rule.id) === enclosing;
        rule = rules[++gap]
      ) {
        // Keep an empty header outside an occupied Folder.
      }
    }
    const rows = gaps.get(gap) ?? [];
    rows.push({ kind: "folder", id: folder.id });
    gaps.set(gap, rows);
  }
  const headers = (gap: number) =>
    (gaps.get(gap) ?? []).sort((left, right) => {
      const occupied = Number(first.has(left.id)) - Number(first.has(right.id));
      if (occupied) return occupied;
      const context = anchors.get(left.id) ?? anchors.get(right.id);
      const a = context?.layout.folders.find((folder) => folder.id === left.id);
      const b = context?.layout.folders.find(
        (folder) => folder.id === right.id,
      );
      return a && b ? a.position - b.position : 0;
    });
  const rows = rules.flatMap((rule, index): Entry[] => [
    ...headers(index),
    { kind: "rule", id: rule.id },
  ]);
  rows.push(...headers(rules.length));
  return positioned(rows, new Map(folders), Object.fromEntries(membership));
}

export function mergeFolderDraft(
  base: FolderLayout,
  ours: FolderLayout,
  head: FolderLayout,
  moved: ReadonlySet<string>,
) {
  const original = new Map(base.folders.map((folder) => [folder.id, folder]));
  const own = new Map(ours.folders.map((folder) => [folder.id, folder]));
  const folders = new Map(head.folders.map((folder) => [folder.id, folder]));
  const membership = new Map(Object.entries(head.membership));
  const touched = new Set<string>();
  for (const [id, prior] of original) {
    const draft = own.get(id);
    const latest = folders.get(id);
    if (!draft) {
      folders.delete(id);
      if (latest) touched.add(id);
    } else if (latest && (draft.name !== prior.name || moved.has(id))) {
      folders.set(id, { ...latest, name: draft.name });
      touched.add(id);
    }
  }
  for (const [id, folder] of own) {
    if (original.has(id)) continue;
    folders.set(id, folder);
    touched.add(id);
  }
  for (const rule of new Set([
    ...Object.keys(base.membership),
    ...Object.keys(ours.membership),
    ...membership.keys(),
  ])) {
    const prior = base.membership[rule];
    const draft = ours.membership[rule];
    if (prior !== draft) {
      if (draft && folders.has(draft)) {
        membership.set(rule, draft);
        touched.add(draft);
      } else membership.delete(rule);
      if (prior && folders.has(prior)) touched.add(prior);
    }
    const target = membership.get(rule);
    if (target && !folders.has(target)) membership.delete(rule);
  }
  return { folders, membership, touched };
}

export function afterFolder(layout: FolderLayout, rules: Rule[], id: string) {
  const rows = entries(layout, rules);
  const header = rows.findIndex(
    (row) => row.kind === "folder" && row.id === id,
  );
  if (header < 0) return [];
  return rows
    .slice(header + 1)
    .filter((row) => row.kind === "folder" || layout.membership[row.id] !== id);
}
