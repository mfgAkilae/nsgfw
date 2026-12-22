import {
  folderOperations,
  materializeFolders,
  mergeFolderDraft,
  restoreFolderHeaders,
  versionFolders,
  type Folder,
  type FolderLayout,
  type FolderOperation,
} from "./folder-layout.js";
import { invalidateRebasedApprovals } from "./approval-review.js";
import { sql, type Kysely, type Selectable } from "kysely";
import { changeSetScopes } from "./audit-log.js";
import { rebaseScopes } from "./edit-audit-scopes.js";
import {
  defaultInternalAddressSpace,
  type AuditEvent,
  type Rule,
  type RuleBase,
} from "@nsgfw/model";
import {
  placementOverlap,
  resolveCoverage,
  type PlacementInventory,
} from "@nsgfw/engine";
import type { Database } from "./index.js";
import { replayRules } from "./rule-operations.js";
import { baseline } from "./rule-edits.js";
import { asgObjectPairs } from "./external-asg.js";
import {
  zoneOperations,
  replayZones,
  pinnedInventory,
} from "./zone-onboarding.js";
import {
  effectiveKeys,
  ruleOperations,
  objectOperations,
  archiveOperations,
  operationsAt,
} from "./effective-operations.js";
import {
  applyObject,
  type Collection,
  type LibraryObject,
} from "./object-edits.js";
import {
  rebaseRules,
  disputedPositions,
  interactingPositions,
  pairKey,
  type AuthoredOperation,
} from "./rebase-rules.js";

export type Db = Kysely<Database>;
export type OpenSet = Selectable<Database["change_set"]>;
export type ConflictKind =
  "rule" | "object" | "zone" | "position" | "setting" | "folder";
export type ConflictValue =
  | Rule
  | RuleBase["addresses" | "services" | "serviceGroups" | "zones"][number]
  | { prefixes: readonly string[] }
  | (Folder & { members: string[]; moved: boolean })
  | boolean
  | null;
export interface Conflict {
  id: string;
  kind: ConflictKind;
  entity_id: string;
  peer: string;
  base_version: number;
  theirs_version: number;
  committer: string;
  base: ConflictValue;
  theirs: ConflictValue;
  ours: ConflictValue;
}
type Base = Awaited<ReturnType<typeof baseline>>;
const json = (v: ConflictValue) => (v === null ? null : JSON.stringify(v));
export function entity(
  base: Base,
  kind: ConflictKind,
  id: string,
): ConflictValue {
  const rows =
    kind === "zone"
      ? base.zones
      : kind === "object"
        ? [...base.addresses, ...base.services, ...base.serviceGroups]
        : base.rules;
  return rows.find((r) => r.id === id) ?? null;
}

export async function conflictsFor(db: Db, setId: string) {
  return (
    await sql<Conflict>`select f.id,f.kind,f.entity_id,f.peer,f.base_version,f.theirs_version,c.actor_name as committer,
    f.base,f.theirs,f.ours from rebase_conflict f join version_commit c on c.number=f.theirs_version
    where f.set_id=${setId} and f.resolved_revision is null order by f.kind,f.entity_id,f.peer`.execute(
      db,
    )
  ).rows;
}
async function record(
  db: Db,
  set: Pick<OpenSet, "id" | "base_version">,
  version: number,
  kind: ConflictKind,
  id: string,
  peer: string,
  base: ConflictValue,
  theirs: ConflictValue,
  ours: ConflictValue,
) {
  await sql`insert into rebase_conflict(set_id,kind,entity_id,peer,base_version,theirs_version,base,theirs,ours)
    values(${set.id},${kind},${id},${peer},${set.base_version},${version},${json(base)}::jsonb,${json(theirs)}::jsonb,${json(ours)}::jsonb)
    on conflict(set_id,kind,entity_id,peer) where resolved_revision is null do update
    set theirs_version=excluded.theirs_version,theirs=excluded.theirs,ours=excluded.ours`.execute(
    db,
  );
}

export async function replaceRuleOperations(
  db: Db,
  set: OpenSet,
  ops: AuthoredOperation[],
) {
  await archiveOperations(
    db,
    "rule",
    set.id,
    set.base_version,
    set.revision + 1,
  );
  for (let at = 0; at < ops.length; at += 500) {
    const rows = ops.slice(at, at + 500).map((op) => ({
      set_id: set.id,
      revision: ++set.revision,
      verb: op.verb,
      rule_id: op.value.id,
      previous_id: op.previous_id,
      next_id: op.next_id,
      placement_folder_id: op.placement_folder_id,
      placement_folder_lost: op.placement_folder_lost,
      folder_layout: op.folder_layout,
      author_id: op.author_id,
      author_tenant: op.author_tenant,
      value: JSON.stringify(op.value),
    }));
    await db.insertInto("rule_operation").values(rows).execute();
  }
}

export async function advanceDraft(db: Db, set: OpenSet, version: number) {
  await db
    .updateTable("change_set")
    .set({
      revision: ++set.revision,
      base_version: version,
      rebase_positions: JSON.stringify(set.rebase_positions),
    })
    .where("id", "=", set.id)
    .execute();
  await db
    .updateTable("current_change_set")
    .set({ token: sql<string>`gen_random_uuid()` })
    .where("set_id", "=", set.id)
    .execute();
}

async function rebaseObject(
  db: Db,
  set: OpenSet,
  head: Base,
  ours: Base,
  id: string,
  ops: Awaited<ReturnType<typeof objectOperations>>,
) {
  const latest = ops.findLast((op) => op.object_id === id);
  if (!latest) return;
  const { author_tenant, author_id } = latest;
  const asgPin =
    latest.value?.kind === "externalAsg" &&
    ops.findLast(
      (op) =>
        op.object_id === id &&
        op.asg_pin?.id ===
          (latest.value?.kind === "externalAsg" &&
            latest.value.asgId.toLowerCase()),
    )?.asg_pin;
  const kinds: Collection[] = ["addresses", "services", "serviceGroups"];
  const local = kinds.find((k) => ours[k].some((o) => o.id === id));
  const remote = kinds.find((k) => head[k].some((o) => o.id === id));
  // A locally edited Object deleted at head is now a create. Revert reads this
  // intent on the new base, including a replacement across Object collections.
  await archiveOperations(
    db,
    "object",
    set.id,
    set.base_version,
    set.revision + 1,
    id,
  );
  async function write(
    kind: Collection,
    value: LibraryObject | null,
    verb: "create" | "edit" | "delete",
  ) {
    await db
      .insertInto("object_operation")
      .values({
        author_tenant,
        author_id,
        kind,
        object_id: id,
        set_id: set.id,
        revision: ++set.revision,
        value: value ? JSON.stringify(value) : null,
        ...(value?.kind === "externalAsg" &&
          asgPin && {
            asg_pin: JSON.stringify(asgPin),
          }),
        verb,
      })
      .execute();
  }
  if (remote && local !== remote) await write(remote, null, "delete");
  const localValue = local && ours[local].find((o) => o.id === id);
  if (local && localValue)
    await write(local, localValue, local === remote ? "edit" : "create");
  else if (!remote) await write(latest.kind, null, "delete");
}

async function publishedTouches(db: Db, after: number, through: number) {
  return (
    await sql<{
      kind: ConflictKind;
      id: string;
      version: number;
    }>`select case when kind in ('addresses','services','serviceGroups') then 'object'
        when kind='rule' and verb='move' then 'position' else kind end as kind,id,max(number) as version
      from version_commit c cross join lateral (${effectiveKeys(sql.ref("c.set_id"), sql.ref("c.revision"))}) ops
      where c.number>${after} and c.number<=${through} group by 1,2`.execute(db)
  ).rows;
}

/** A draft Rule can lose an Object to another publication. The full Preview
 * reports the missing reference. Other Rules still participate in order checks. */
function draftOverlap(candidate: RuleBase, pins: PlacementInventory) {
  const subnets =
    pins.subnets &&
    new Map(
      pins.subnets.map((s) => [s.id.toLowerCase(), s.vnetId.toLowerCase()]),
    );
  const base = {
    ...candidate,
    zones: subnets
      ? candidate.zones.filter(
          (z) =>
            subnets.get(z.subnetId.toLowerCase()) === z.vnetId.toLowerCase(),
        )
      : candidate.zones,
  };
  const coverage = resolveCoverage(base, pins);
  try {
    return placementOverlap(base, pins, coverage.zonePrefixes);
  } catch (error) {
    if (!(error instanceof RangeError) || !error.message.startsWith("Missing "))
      throw error;
    const rules = base.rules.filter((rule) => {
      try {
        Array.from(coverage.candidates(rule));
        return true;
      } catch (e) {
        if (e instanceof RangeError && e.message.startsWith("Missing "))
          return false;
        throw e;
      }
    });
    return placementOverlap({ ...base, rules }, pins, coverage.zonePrefixes);
  }
}

export async function rebaseCandidate(
  db: Db,
  set: Pick<OpenSet, "id">,
  head: RuleBase,
  inventory: PlacementInventory,
  revision?: number,
) {
  const rules = await ruleOperations(db, set.id, revision),
    zones = await zoneOperations(db, set.id, revision);
  const candidate = {
    ...head,
    rules: replayRules(head.rules, rules),
    zones: replayZones(head.zones, zones),
    addresses: [...head.addresses],
    services: [...head.services],
    serviceGroups: [...head.serviceGroups],
  };
  for (const op of await objectOperations(db, set.id, revision))
    applyObject(candidate, op.kind, op.object_id, op.value);
  const space = await db
    .selectFrom(
      operationsAt("internal_space_operation", set.id, revision).as("op"),
    )
    .select("prefixes")
    .orderBy("revision", "desc")
    .limit(1)
    .executeTakeFirst();
  if (space) candidate.internalAddressSpace = space.prefixes;
  const onboard = zones.filter((z) => z.verb === "onboard");
  const pins = onboard.length
    ? pinnedInventory(
        inventory,
        head.zones,
        onboard.map((z) => z.pins),
      )
    : inventory;
  const placed = new Set(
    rules
      .filter((r) => r.verb === "move" || r.verb === "create")
      .map((r) => r.rule_id),
  );
  return { candidate, pins, placed, rules };
}

/** Each decision is checked against the actual candidate, including earlier
 * choices. Keep the original order evidence until this round of review ends. */
export async function reviewPositions(
  db: Db,
  set: OpenSet,
  { candidate, pins, placed }: Awaited<ReturnType<typeof rebaseCandidate>>,
) {
  let intersects: ReturnType<typeof draftOverlap> | undefined;
  const active = interactingPositions(
    set.rebase_positions,
    candidate.rules,
    placed,
    (a, b) => {
      intersects ??= draftOverlap(candidate, pins);
      return intersects(a, b);
    },
  );
  const required = new Set<string>();
  const open = await conflictsFor(db, set.id);
  const existing = new Map(
    open
      .filter((c) => c.kind === "position")
      .map((c) => [JSON.stringify([c.entity_id, c.peer]), c]),
  );
  for (const { position: p, above } of active) {
    if (p.confirmed === above) continue;
    delete p.confirmed;
    const key = JSON.stringify([p.id, p.peer]);
    required.add(key);
    const current = existing.get(key);
    if (
      current?.theirs_version === p.theirsVersion &&
      current.theirs === p.theirs &&
      current.ours === p.ours
    )
      continue;
    await record(
      db,
      { id: set.id, base_version: p.baseVersion },
      p.theirsVersion,
      "position",
      p.id,
      p.peer,
      p.base,
      p.theirs,
      p.ours,
    );
  }
  for (const c of open) {
    if (
      c.kind === "position" &&
      !required.has(JSON.stringify([c.entity_id, c.peer]))
    ) {
      await sql`update rebase_conflict set resolved_revision=${set.revision + 1},
        resolution='{"choice":"noLongerApplicable"}'::jsonb where id=${c.id}`.execute(
        db,
      );
    }
  }
  if (!required.size && !open.some((c) => c.kind !== "position"))
    set.rebase_positions = [];
}

type ZoneOperation = Awaited<ReturnType<typeof zoneOperations>>[number];
async function replaceZoneOperation(
  db: Db,
  set: OpenSet,
  op: ZoneOperation,
  verb: ZoneOperation["verb"],
  value: ZoneOperation["value"],
) {
  await archiveOperations(
    db,
    "zone",
    set.id,
    set.base_version,
    set.revision + 1,
    op.value.id,
  );
  op.verb = verb;
  op.value = value;
  op.pins = {};
  op.revision = ++set.revision;
  await db
    .insertInto("zone_operation")
    .values({
      set_id: set.id,
      zone_id: value.id,
      verb,
      revision: op.revision,
      author_id: op.author_id,
      author_tenant: op.author_tenant,
      value: JSON.stringify(value),
      pins: "{}",
    })
    .execute();
}
async function coalesceZones(
  db: Db,
  set: OpenSet,
  head: RuleBase,
  zones: ZoneOperation[],
) {
  // A Restore retains a historical ID. Normal onboarding after removal
  // allocates a fresh one. Once one publishes, its ID and Azure binding are
  // canonical for that subnet. Rebind only this draft's desired changes.
  const aliases = new Map<string, string>();
  const headSubnets = new Map(
    head.zones.map((z) => [z.subnetId.toLowerCase(), z]),
  );
  for (const op of zones) {
    if (op.verb !== "onboard" && op.verb !== "reinstate") continue;
    const remote = headSubnets.get(op.value.subnetId.toLowerCase());
    if (
      !remote ||
      remote.id === op.value.id ||
      zones.some((z) => z.value.id === remote.id)
    )
      continue;
    aliases.set(op.value.id, remote.id);
    await replaceZoneOperation(db, set, op, "edit", {
      ...remote,
      name: op.value.name,
      settings: op.value.settings,
    });
  }
  return aliases;
}

// Retain the surviving side of a disputed deletion in the draft until the
// Author decides. Plain membership edits never enter this conflict path.
async function reconcileFolderHeaders(
  db: Db,
  set: OpenSet,
  version: number,
  base: FolderLayout,
  ours: FolderLayout,
  head: FolderLayout,
  moves: ReadonlySet<string>,
  draft: ReturnType<typeof mergeFolderDraft>,
) {
  const local = new Map(ours.folders.map((folder) => [folder.id, folder]));
  const remote = new Map(head.folders.map((folder) => [folder.id, folder]));
  const pending = new Map(
    (await conflictsFor(db, set.id))
      .filter((conflict) => conflict.kind === "folder" && !conflict.peer)
      .map((conflict) => [conflict.entity_id, conflict]),
  );
  const changed = await sql<{ folder_id: string; version: number }>`
    select f.folder_id,max(c.number) as version from version_commit c
    join folder_operation f on f.set_id=c.set_id and f.revision<=c.revision
    where c.number>${set.base_version} and c.number<=${version} and f.verb='move'
      and f.folder_id=any(${base.folders.map(({ id }) => id)}::text[])
    group by f.folder_id`.execute(db);
  const remoteMoves = new Map(
    changed.rows.map((row) => [row.folder_id, row.version]),
  );
  const describe = (
    folder: Folder | undefined,
    layout: FolderLayout,
    moved = false,
  ) =>
    folder
      ? {
          ...folder,
          moved,
          members: Object.keys(layout.membership).filter(
            (rule) => layout.membership[rule] === folder.id,
          ),
        }
      : null;
  for (const prior of base.folders) {
    const { id } = prior;
    const own = local.get(id);
    const latest = remote.get(id);
    const open = pending.get(id);
    const moved = moves.has(id);
    const remoteMove = remoteMoves.get(id);
    const localChanged = !own || own.name !== prior.name || moved;
    const remoteChanged =
      !latest || latest.name !== prior.name || remoteMove !== undefined;
    if (open?.ours === null && !latest) {
      draft.folders.delete(id);
      draft.touched.delete(id);
      for (const [rule, folder] of draft.membership)
        if (folder === id) draft.membership.delete(rule);
      await sql`update rebase_conflict set resolved_revision=${set.revision + 1},
        resolution='{"choice":"removed"}'::jsonb where id=${open.id}`.execute(
        db,
      );
      continue;
    }
    if ((!localChanged && !open) || !remoteChanged || (!own && !latest))
      continue;
    const localValue = open?.ours === null ? null : describe(own, ours, moved);
    await record(
      db,
      set,
      remoteMove ?? version,
      "folder",
      id,
      "",
      describe(prior, base),
      describe(latest, head, remoteMove !== undefined),
      localValue,
    );
    if (!own && latest) {
      draft.folders.set(id, latest);
      for (const [rule, folder] of Object.entries(head.membership))
        if (folder === id && !ours.membership[rule])
          draft.membership.set(rule, id);
    } else if (own && !latest) {
      draft.folders.set(id, own);
      for (const [rule, folder] of Object.entries(ours.membership))
        if (folder === id && !head.membership[rule])
          draft.membership.set(rule, id);
    }
    draft.touched.add(id);
  }
}

/** Runs inside publication's exclusive lock, including sets that are not current. */
/** Recover the author of a membership-only placement from Folder snapshots.
 * In particular, a later rename does not get credit for placing a member. */
function folderMemberPlacements(
  tenant: string,
  base: FolderLayout,
  ours: FolderLayout,
  rules: Rule[],
  available: FolderLayout,
  edits: FolderOperation[],
) {
  if (!edits.length) return;
  const membership = new Map(Object.entries(base.membership));
  const authors = new Map<string, string>();
  for (const edit of edits) {
    if (!edit.layout) continue;
    for (const id of edit.members) {
      const current = membership.get(id);
      const next = edit.layout.membership[id];
      if (current === next) continue;
      // A normalized layout can contain edits to several Folders. Only use
      // the operation that owns this change of membership.
      if (next === edit.folder_id) {
        membership.set(id, next);
        authors.set(id, edit.author_id);
      } else if (current === edit.folder_id || edit.folder_id === "ungrouped") {
        membership.delete(id);
        authors.delete(id);
      }
    }
  }
  if (!authors.size) return;
  const folders = new Set(available.folders.map(({ id }) => id));
  const placements = new Map<string, AuthoredOperation>();
  for (const rule of rules) {
    const folder = ours.membership[rule.id];
    const author = authors.get(rule.id);
    if (
      !author ||
      !folder ||
      !folders.has(folder) ||
      base.membership[rule.id] === folder ||
      membership.get(rule.id) !== folder
    )
      continue;
    placements.set(rule.id, {
      verb: "move",
      value: rule,
      previous_id: null,
      next_id: null,
      placement_folder_id: folder,
      folder_layout: true,
      author_id: author,
      author_tenant: tenant,
    });
  }
  return placements;
}

async function rebaseFolderOperations(
  db: Db,
  set: OpenSet,
  version: number,
  state: {
    mergedRules: Rule[];
    headRules: Rule[];
    ownRules: Rule[];
    baseFolders: FolderLayout;
    ownFolders: FolderLayout;
    headFolders: FolderLayout;
    folderEdits: FolderOperation[];
    draft: ReturnType<typeof mergeFolderDraft>;
    folderMoves: Set<string>;
    localMoves: Set<string>;
    placedRules: ReadonlySet<string>;
    normalized: AuthoredOperation[];
  },
) {
  const { draft, headFolders, ownFolders, baseFolders, folderMoves } = state;
  const base = new Map(
    baseFolders.folders.map((folder) => [folder.id, folder]),
  );
  const head = new Map(
    headFolders.folders.map((folder) => [folder.id, folder]),
  );
  const own = new Map(ownFolders.folders.map((folder) => [folder.id, folder]));
  const latest = new Map(state.folderEdits.map((op) => [op.folder_id, op]));
  const ids = [...draft.touched];
  const members = (layout: FolderLayout, id: string) =>
    Object.keys(layout.membership).filter(
      (rule) => layout.membership[rule] === id,
    );
  const removed = [...new Set([...base.keys(), ...own.keys()])].filter(
    (id) => !head.has(id) || !own.has(id),
  );
  if (removed.length)
    await sql`update rebase_conflict set resolved_revision=${set.revision + 1},
      resolution='{"choice":"removed"}'::jsonb
      where set_id=${set.id} and kind='folder' and peer<>'' and entity_id=any(${removed}::text[])
        and resolved_revision is null`.execute(db);
  const surviving = new Set(state.mergedRules.map((rule) => rule.id));
  const placements = new Set([
    ...Object.keys(baseFolders.membership),
    ...Object.keys(ownFolders.membership),
    ...Object.keys(headFolders.membership),
  ]);
  for (const id of placements) {
    const prior = baseFolders.membership[id];
    const local = ownFolders.membership[id];
    const remote = headFolders.membership[id];
    if (
      !surviving.has(id) ||
      (local === prior && !state.placedRules.has(id)) ||
      remote === prior ||
      local === remote ||
      (local && !draft.folders.has(local)) ||
      (remote && !draft.folders.has(remote)) ||
      (prior && (!head.has(prior) || !own.has(prior)))
    )
      continue;
    const value = (folder: Folder | undefined) => ({
      ...(folder ?? { id: "ungrouped", name: "", position: 0 }),
      members: [id],
      moved: false,
    });
    await record(
      db,
      set,
      version,
      "folder",
      local ?? "ungrouped",
      id,
      value(prior ? base.get(prior) : undefined),
      value(remote ? head.get(remote) : undefined),
      value(local ? own.get(local) : undefined),
    );
  }
  for (const id of draft.membership.keys())
    if (!surviving.has(id)) draft.membership.delete(id);
  for (const op of state.normalized) {
    if (op.verb !== "move" && op.verb !== "create") continue;
    if (op.placement_folder_id && draft.folders.has(op.placement_folder_id))
      draft.membership.set(op.value.id, op.placement_folder_id);
    else if (op.placement_folder_id !== undefined)
      draft.membership.delete(op.value.id);
  }
  const anchors = new Map(
    [...state.localMoves].map((id) => [
      id,
      { layout: ownFolders, rules: state.ownRules },
    ]),
  );
  const layout = restoreFolderHeaders(
    headFolders,
    state.headRules,
    state.mergedRules,
    draft.folders,
    draft.membership,
    anchors,
  );
  await archiveOperations(
    db,
    "folder",
    set.id,
    set.base_version,
    set.revision + 1,
  );
  for (const id of ids) {
    const remote = head.get(id);
    const candidate = draft.folders.get(id);
    const source = latest.get(id) ?? state.folderEdits.at(-1);
    if (!source) continue;
    const verb = !candidate
      ? "delete"
      : folderMoves.has(id)
        ? "move"
        : !remote
          ? "create"
          : "edit";
    const ruleIds = [
      ...new Set([...members(headFolders, id), ...members(layout, id)]),
    ];
    await sql`insert into folder_operation(set_id,revision,folder_id,name,verb,layout,members,author_id)
      values(${set.id},${++set.revision},${id},${candidate?.name ?? remote?.name ?? ""},${verb},
        ${JSON.stringify(layout)}::jsonb,${ruleIds},${source.author_id})`.execute(
      db,
    );
  }
}

export async function rebaseOpenSets(
  db: Db,
  version: number,
  head: RuleBase,
  inventory: PlacementInventory,
  publisher: { id: string; name: string },
  audit: (event: AuditEvent) => void,
  newRevert?: { id: string; inverseBase: number },
) {
  // A new Revert must be inserted at HEAD. Its operations still describe
  // the inverse on the rejected Version until this transaction rebases them.
  const targets = newRevert
    ? sql`s.id=${newRevert.id} and s.base_version=${version}`
    : sql`s.base_version<${version}`;
  const open = sql`not s.discarded and ${targets} and not exists(select 1 from version_commit c where c.set_id=s.id)`;
  // Rebase changes the revision, never the primary key. Preview completion
  // needs a foreign-key reference to this set while it owns its request row.
  const sets = (
    await sql<OpenSet>`select s.* from change_set s where ${open} order by s.id for no key update`.execute(
      db,
    )
  ).rows;
  for (const set of sets) {
    if (newRevert) set.base_version = newRevert.inverseBase;
    if (set.revision === 0) {
      await db
        .updateTable("change_set")
        .set({ base_version: version })
        .where("id", "=", set.id)
        .execute();
      continue;
    }
    const base = await baseline(db, set.base_version);
    const rules = await ruleOperations(db, set.id),
      objects = await objectOperations(db, set.id);
    const zones = await zoneOperations(db, set.id);
    const aliases = await coalesceZones(db, set, head, zones);
    const reboundObjects = new Set<string>();
    if (aliases.size) {
      const references = (ids: string[]) => [
        ...new Set(ids.map((id) => aliases.get(id) ?? id)),
      ];
      for (const op of rules)
        op.value = {
          ...op.value,
          source: references(op.value.source),
          destination: references(op.value.destination),
        };
      for (const op of objects) {
        if (
          op.value?.kind !== "addressGroup" ||
          !op.value.members.some((id) => aliases.has(id))
        )
          continue;
        op.value = { ...op.value, members: references(op.value.members) };
        reboundObjects.add(op.object_id);
      }
    }
    const headFolders = await versionFolders(db, version);
    const baseFolders = await versionFolders(db, set.base_version);
    const folderEdits = await folderOperations(db, set.id, undefined, {
      everyLayout: true,
    });
    const ownRules = replayRules(base.rules, rules);
    const ownFolders = materializeFolders(
      { rules: base.rules, layout: baseFolders },
      ownRules,
      rules,
      folderEdits.at(-1),
    );
    const folderMoves = new Set(
      folderEdits.filter((op) => op.verb === "move").map((op) => op.folder_id),
    );
    // A Rule move or create conflicts with a concurrent change to the same
    // Rule's Folder (ADR 0021), also when no folder_operation exists or the
    // Rule stays in its Folder. It needs the Folder draft as well.
    const placedRules = new Set(
      rules
        .filter((op) => op.verb === "move" || op.verb === "create")
        .map((op) => op.rule_id),
    );
    const placedInFolder = [...placedRules].some((id) =>
      [ownFolders, headFolders].some(
        ({ membership }) => membership[id] !== baseFolders.membership[id],
      ),
    );
    const folderDraft =
      folderEdits.length || placedInFolder
        ? mergeFolderDraft(baseFolders, ownFolders, headFolders, folderMoves)
        : undefined;
    if (folderDraft)
      await reconcileFolderHeaders(
        db,
        set,
        version,
        baseFolders,
        ownFolders,
        headFolders,
        folderMoves,
        folderDraft,
      );
    const placementFolders = folderDraft
      ? {
          ...headFolders,
          folders: [
            ...headFolders.folders.filter((folder) =>
              folderDraft.folders.has(folder.id),
            ),
            ...ownFolders.folders.filter(
              (folder) =>
                folderDraft.folders.has(folder.id) &&
                !headFolders.folders.some((head) => head.id === folder.id),
            ),
          ].sort((a, b) => a.position - b.position),
        }
      : headFolders;
    const localMoves = new Set([
      ...folderMoves,
      ...placementFolders.folders
        .filter(
          (folder) =>
            !headFolders.folders.some((head) => head.id === folder.id),
        )
        .map((folder) => folder.id),
    ]);
    const layout =
      placementFolders.folders.length || baseFolders.folders.length
        ? {
            head: placementFolders,
            headFolders: headFolders.folders,
            base: baseFolders,
            ours: ownFolders,
            localMoves,
            memberPlacements: folderMemberPlacements(
              set.tenant_id,
              baseFolders,
              ownFolders,
              ownRules,
              placementFolders,
              folderEdits,
            ),
          }
        : undefined;
    const merged = rebaseRules(base.rules, head.rules, rules, layout);
    const ours = {
      ...structuredClone(base),
      rules: merged.ours,
      zones: replayZones(base.zones, zones),
    };
    for (const op of objects)
      applyObject(ours, op.kind, op.object_id, op.value);
    const editedRules = new Set(
      rules.filter((r) => r.verb !== "move").map((r) => r.rule_id),
    );
    const editedObjects = new Set(objects.map((o) => o.object_id));
    const touched = {
      rule: editedRules,
      object: editedObjects,
      zone: new Set(zones.map((z) => z.value.id)),
    };
    const changes = await publishedTouches(db, set.base_version, version);
    const moved = new Set(
      changes.filter((c) => c.kind === "position").map((c) => c.id),
    );
    for (const touch of changes) {
      if (touch.kind === "folder") continue;
      if (touch.kind === "setting") {
        const local = await db
          .selectFrom("internal_space_operation")
          .select("prefixes")
          .where("set_id", "=", set.id)
          .orderBy("revision", "desc")
          .executeTakeFirst();
        if (local) {
          const prior = await db
            .selectFrom("version_translation")
            .select("internal_address_space")
            .where("version", "=", set.base_version)
            .executeTakeFirst();
          await record(
            db,
            set,
            touch.version,
            "setting",
            touch.id,
            "",
            {
              prefixes: prior?.internal_address_space ?? [
                ...defaultInternalAddressSpace,
              ],
            },
            { prefixes: head.internalAddressSpace },
            local,
          );
        }
        continue;
      }
      if (touch.kind === "position" || !touched[touch.kind].has(touch.id))
        continue;
      await record(
        db,
        set,
        touch.version,
        touch.kind,
        touch.id,
        "",
        entity(base, touch.kind, touch.id),
        entity(head, touch.kind, touch.id),
        entity(ours, touch.kind, touch.id),
      );
      if (touch.kind === "object") {
        await rebaseObject(db, set, head, ours, touch.id, objects);
        reboundObjects.delete(touch.id);
      }
      if (touch.kind === "zone") {
        const op = zones.find((z) => z.value.id === touch.id),
          remote = head.zones.find((z) => z.id === touch.id);
        if (!op) continue;
        const verb =
          op.verb === "remove"
            ? "remove"
            : remote
              ? "edit"
              : op.verb === "onboard"
                ? "onboard"
                : "reinstate";
        if (verb !== op.verb) {
          await replaceZoneOperation(db, set, op, verb, {
            ...op.value,
            prefixes: remote?.prefixes ?? op.value.prefixes,
          });
        }
      }
    }
    for (const id of reboundObjects)
      await rebaseObject(db, set, head, ours, id, objects);
    // An Object of the draft that now shares its ASG with an Object of the
    // other role is a conflict naming that Object, unless head already
    // held that pair.
    if (editedObjects.size) {
      const merged = head.addresses.filter((o) => !editedObjects.has(o.id));
      for (const id of editedObjects) {
        const value = ours.addresses.find((o) => o.id === id);
        if (value) merged.push(value);
      }
      const known = new Set(
        asgObjectPairs(head.addresses).flatMap((p) =>
          [...p.external, ...p.managed].map((o) => p.asgId + "|" + o.id),
        ),
      );
      for (const pair of asgObjectPairs(merged))
        for (const [mine, others] of [
          [pair.external, pair.managed],
          [pair.managed, pair.external],
        ] as const)
          for (const object of mine) {
            const peer = others.find((o) => o.id !== object.id);
            if (
              !peer ||
              !editedObjects.has(object.id) ||
              known.has(pair.asgId + "|" + object.id)
            )
              continue;
            await record(
              db,
              set,
              version,
              "object",
              object.id,
              peer.id,
              entity(base, "object", object.id),
              entity(head, "object", object.id),
              entity(ours, "object", object.id),
            );
          }
    }
    const evidence = new Map(
      set.rebase_positions.map((p) => [pairKey(p.id, p.peer), p]),
    );
    const unresolvedRules = merged.placed.size
      ? new Set(
          (await conflictsFor(db, set.id))
            .filter((c) => c.kind === "rule")
            .map((c) => c.entity_id),
        )
      : undefined;
    for (const p of disputedPositions(
      merged.ours,
      merged.rules,
      merged.placed,
      {
        base: base.rules,
        head: head.rules,
        moved,
      },
      unresolvedRules,
    )) {
      evidence.set(pairKey(p.id, p.peer), {
        ...p,
        baseVersion: set.base_version,
        theirsVersion: version,
      });
    }
    set.rebase_positions = [...evidence.values()];
    const availableFolders = new Set(
      placementFolders.folders.map((folder) => folder.id),
    );
    const movedByRebase = new Set(
      merged.normalized
        .filter((op) => op.verb === "create" || op.verb === "move")
        .map((op) => op.value.id),
    );
    const folderAuthor = folderEdits.at(-1)?.author_id;
    if (folderAuthor) {
      for (const [index, value] of merged.rules.entries()) {
        const destination = ownFolders.membership[value.id];
        if (
          !destination ||
          baseFolders.membership[value.id] === destination ||
          availableFolders.has(destination) ||
          movedByRebase.has(value.id)
        )
          continue;
        merged.normalized.push({
          verb: "move",
          value,
          previous_id: merged.rules[index - 1]?.id ?? null,
          next_id: merged.rules[index + 1]?.id ?? null,
          placement_folder_id: "",
          placement_folder_lost: true,
          folder_layout: true,
          author_id: folderAuthor,
          author_tenant: set.tenant_id,
        });
      }
    }
    if (rules.length || merged.normalized.length)
      await replaceRuleOperations(db, set, merged.normalized);
    if (folderDraft)
      await rebaseFolderOperations(db, set, version, {
        mergedRules: merged.rules,
        headRules: head.rules,
        ownRules,
        baseFolders,
        ownFolders,
        headFolders,
        folderEdits,
        draft: folderDraft,
        folderMoves,
        localMoves,
        placedRules,
        normalized: merged.normalized,
      });

    if (set.rebase_positions.length)
      await reviewPositions(
        db,
        set,
        await rebaseCandidate(db, set, head, inventory),
      );
    await advanceDraft(db, set, version);
    await invalidateRebasedApprovals(
      db,
      set.tenant_id,
      set.id,
      set.revision,
      audit,
    );
    const conflicts = await conflictsFor(db, set.id);
    const ruleIds = new Set([
      ...rules.map((r) => r.rule_id),
      ...conflicts.filter((f) => f.kind === "position").map((f) => f.peer),
    ]);
    const zoneIds = new Set([
      ...touched.zone,
      ...aliases.keys(),
      ...aliases.values(),
    ]);
    audit({
      tenantId: set.tenant_id,
      actorId: publisher.id,
      actor: publisher.name,
      kind: "changeSets",
      action: "rebaseChangeSet",
      setId: set.id,
      subject: set.id,
      result: "success",
      reason:
        "V" +
        String(set.base_version) +
        " → V" +
        String(version) +
        " · " +
        String(conflicts.length) +
        " open conflicts",
      scopes: [
        ...(await changeSetScopes(db, set.id)),
        ...rebaseScopes(ours, inventory, ruleIds, editedObjects, zoneIds),
        ...rebaseScopes(head, inventory, ruleIds, editedObjects, zoneIds),
      ],
    });
  }
}
