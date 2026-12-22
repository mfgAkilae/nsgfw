import type { Rule } from "@nsgfw/model";
import { restoreFolderHeaders, type FolderLayout } from "./folder-layout.js";
import { HistoryConflict } from "./history-operations.js";

export interface RemovedFolderChoice {
  id: string;
  name: string;
  members: string[];
  former: string[];
}

/** Folders are contiguous runs of Rules. Report the one that `order` splits. */
export function requireWholeFolders(
  order: Rule[],
  membership: ReadonlyMap<string, string>,
) {
  const closed = new Set<string>();
  let previous: string | undefined;
  for (const rule of order) {
    const next = membership.get(rule.id);
    if (next === previous) continue;
    if (previous) closed.add(previous);
    if (next && closed.has(next)) throw new HistoryConflict(next);
    previous = next;
  }
}

type VisibleFolders = { layout: FolderLayout; visible: ReadonlySet<string> };

/** Compare the Folders of the latest Version with those a history draft gives.
 * A person reads a Folder that is empty or holds a Rule they read. They change
 * only Folders they read there, place only Rules they read, and bring a name
 * back only from a Folder they read in the Version that held it. */
export function changesHiddenFolder(
  current: VisibleFolders,
  next: FolderLayout,
  source: VisibleFolders,
  createdRules: ReadonlySet<string>,
) {
  const reader = ({ layout, visible }: VisibleFolders) => {
    const members = Object.entries(layout.membership);
    const occupied = new Set(members.map(([, folder]) => folder));
    const readable = new Set(
      members.flatMap(([rule, folder]) => (visible.has(rule) ? [folder] : [])),
    );
    return (id: string) => !occupied.has(id) || readable.has(id);
  };
  const readsNow = reader(current);
  const readThen = reader(source);
  const names = (layout: FolderLayout) =>
    new Map(layout.folders.map((folder) => [folder.id, folder.name]));
  const before = names(current.layout);
  const after = names(next);
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(id) === after.get(id)) continue;
    if (before.has(id) && !readsNow(id)) return true;
    if (after.has(id) && !readThen(id)) return true;
  }
  const from = current.layout.membership;
  const to = next.membership;
  for (const id of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const old = from[id];
    const folder = to[id];
    if (old === folder) continue;
    if (folder && before.has(folder) && !readsNow(folder)) return true;
    // Removing a Folder leaves its Rules in place, also those not shown.
    const ungrouped = old && !after.has(old) && !folder;
    if (!ungrouped && !current.visible.has(id) && !createdRules.has(id))
      return true;
  }
  return false;
}

export function revertFolderLayout(
  parent: { layout: FolderLayout; rules: Rule[] },
  published: FolderLayout,
  current: { layout: FolderLayout; rules: Rule[] },
  order: Rule[],
  moved: ReadonlySet<string>,
  decisions: Readonly<Record<string, "restore" | "leave">>,
) {
  const before = new Map(
    parent.layout.folders.map((folder) => [folder.id, folder]),
  );
  const after = new Map(published.folders.map((folder) => [folder.id, folder]));
  const folders = new Map(
    current.layout.folders.map((folder) => [folder.id, folder]),
  );
  const membership = new Map(Object.entries(current.layout.membership));
  const surviving = new Set(order.map((rule) => rule.id));
  const anchors = new Map<string, typeof parent>();
  const removed = new Set<string>();
  const created = new Set<string>();
  const choices: RemovedFolderChoice[] = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id);
    const committed = after.get(id);
    if (old?.name === committed?.name && !moved.has(id)) continue;
    if (folders.get(id)?.name !== committed?.name)
      throw new HistoryConflict(id);
    if (!old) {
      folders.delete(id);
      created.add(id);
    } else if (!committed) {
      removed.add(id);
    } else {
      folders.set(id, old);
      if (moved.has(id)) anchors.set(id, parent);
    }
  }

  // An inverse changes membership only where the selected Commit changed it.
  // Removing a Folder created by that Commit also ungroups newer members.
  for (const id of new Set([
    ...Object.keys(parent.layout.membership),
    ...Object.keys(published.membership),
    ...membership.keys(),
  ])) {
    const own = membership.get(id);
    const old = parent.layout.membership[id];
    const committed = published.membership[id];
    if (!surviving.has(id) || (own && created.has(own))) membership.delete(id);
    if (!surviving.has(id) || old === committed || (old && removed.has(old)))
      continue;
    if (own !== committed && own !== old) throw new HistoryConflict(id);
    if (old && folders.has(old)) membership.set(id, old);
    else membership.delete(id);
  }

  for (const id of removed) {
    const folder = before.get(id);
    if (!folder) continue;
    const former = parent.rules.filter(
      (rule) => parent.layout.membership[rule.id] === id,
    );
    const eligible = new Set(former.map((rule) => rule.id));
    let run: string[] = [];
    let members: string[] = [];
    for (const rule of order) {
      if (eligible.has(rule.id) && !membership.has(rule.id)) {
        run.push(rule.id);
        if (run.length > members.length) members = run;
      } else {
        run = [];
      }
    }
    if (members.length !== former.length) {
      choices.push({ id, name: folder.name, members, former: [...eligible] });
      if (decisions[id] !== "restore") continue;
    }
    folders.set(id, folder);
    anchors.set(id, parent);
    for (const member of members) membership.set(member, id);
  }
  const names = new Set<string>();
  for (const folder of folders.values()) {
    const name = folder.name.toLowerCase();
    if (names.has(name)) throw new HistoryConflict(folder.id);
    names.add(name);
  }
  requireWholeFolders(order, membership);
  return {
    layout: restoreFolderHeaders(
      current.layout,
      current.rules,
      order,
      folders,
      membership,
      anchors,
    ),
    choices,
  };
}
