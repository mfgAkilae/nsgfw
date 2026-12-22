import {
  changesHiddenFolder,
  requireWholeFolders,
  revertFolderLayout,
} from "./history-folders.js";
import { isDeepStrictEqual } from "node:util";
import {
  materializeFolders,
  versionFolders,
  type FolderLayout,
} from "./folder-layout.js";
import { asgPairRefusal } from "./external-asg.js";
import { revertPublisher } from "./prepared-revert.js";
import { rebaseOpenSets } from "./rebase.js";
import { publicationLock } from "./deployment-plan.js";
import type { AuditEvent } from "./audit-log.js";
import { excludedToolSubnets } from "./zone-onboarding.js";
import { effectiveKeys } from "./effective-operations.js";
import { sql, type Kysely } from "kysely";
import { pastExpiry, replayRules, type Operation } from "./rule-operations.js";
import type { Database } from "./index.js";
import {
  appendRuleOperations,
  baseline,
  setCurrentRevision,
} from "./rule-edits.js";
import {
  historyRules,
  HistoryConflict,
  valueChanges,
} from "./history-operations.js";
import {
  defaultInternalAddressSpace,
  type Rule,
  type Zone,
} from "@nsgfw/model";
import { zoneScopes } from "./audit-log.js";
import type { AccessActor } from "./access.js";
import { withCoverage } from "./coverage-access.js";
import { versionVisibility } from "./version-visibility.js";
import { hasRole } from "@nsgfw/model/access";
import { editScopes, usersOfObjects } from "./edit-audit-scopes.js";
import {
  applyObject,
  type Collection,
  type LibraryObject,
} from "./object-edits.js";

export type HistoryAction = "restore" | "revert";
export type HistorySelection = {
  head: number;
  zoneIds: string[];
  folders?: Record<string, "restore" | "leave">;
};

interface CommitSource {
  set_id: string;
  revision: number;
  base_version: number;
}

async function retainedEdits(db: Kysely<Database>, source: CommitSource) {
  const { rows } = await sql<{
    kind: "rule" | "zone" | "setting" | Collection;
    id: string;
    placement: boolean;
  }>`
    select kind,id,(kind='rule' and verb in ('move','delete')) as placement
    from (${effectiveKeys(sql.val(source.set_id), sql.val(source.revision))}) as effective`.execute(
    db,
  );
  const touched = (kind: (typeof rows)[number]["kind"]) =>
    new Set(rows.filter((row) => row.kind === kind).map((row) => row.id));
  const placements = new Set(rows.filter((r) => r.placement).map((r) => r.id));
  return {
    touched,
    placements,
    keys: {
      ids: [...new Set(rows.map((row) => row.id))],
      ruleOrder: placements.size > 0,
    },
  };
}

async function historyPlan(
  trx: Kysely<Database>,
  version: number,
  head: number,
  inverse: CommitSource | undefined,
  folderDecisions?: NonNullable<HistorySelection["folders"]>,
  readable?: ReadonlySet<string>,
) {
  const retained = inverse && (await retainedEdits(trx, inverse));
  const keys = retained?.keys;
  const target = await baseline(trx, inverse?.base_version ?? version, keys);
  const latest = await baseline(trx, head, keys);
  const after =
    inverse && (version === head ? latest : await baseline(trx, version, keys));
  const rules = historyRules(
    latest.rules,
    target.rules,
    after && retained
      ? {
          values: after.rules,
          touched: retained.touched("rule"),
          placements: retained.placements,
        }
      : undefined,
    (rule) => !readable || readable.has(rule.id),
  );
  // A later Commit may have moved a Rule without changing its value.
  // Removing a later-moved Rule would also erase its independent placement.
  const repositioned = rules
    .filter((r) => r.verb === "delete")
    .map((r) => r.value.id);
  if (inverse && version < head && repositioned.length) {
    const later = (
      await sql<{ rule_id: string }>`select r.rule_id from rule_operation r
          join version_commit c on r.set_id=c.set_id and r.revision<=c.revision
          where c.number>${version} and c.number<=${head} and r.verb='move'
            and r.rule_id=any(${repositioned}::text[]) limit 1`.execute(trx)
    ).rows[0];
    if (later) throw new HistoryConflict(later.rule_id);
  }
  const objects = [];
  for (const kind of ["addresses", "services", "serviceGroups"] as const) {
    const changes = valueChanges<LibraryObject>(
      latest[kind],
      target[kind],
      after && retained
        ? { values: after[kind], touched: retained.touched(kind) }
        : undefined,
    );
    for (const change of changes) objects.push({ kind, ...change });
  }
  // Lifecycle steps are opt-in per stable Zone ID.
  const stored =
    !retained || retained.touched("zone").size
      ? await trx
          .selectFrom("version_translation")
          .select("inventory")
          .where("version", "=", head)
          .executeTakeFirst()
      : undefined;
  const subnets = new Map(
    stored?.inventory.subnets?.map((s) => [s.id.toLowerCase(), s]),
  );
  const latestZones = new Map(latest.zones.map((z) => [z.id, z]));
  // Prefixes describe Azure. Compare and replay desired settings with
  // the prefix facts of the latest Version, including on re-onboarding.
  const withCurrentFacts = (z: Zone) => {
    const prefixes =
      subnets.get(z.subnetId.toLowerCase())?.prefixes ??
      latestZones.get(z.id)?.prefixes;
    return prefixes ? { ...z, prefixes: [...prefixes] } : z;
  };
  const currentZones = latest.zones.map(withCurrentFacts);
  const wantedZones = target.zones.map(withCurrentFacts);
  const publishedZones = after?.zones.map(withCurrentFacts);
  const gateways = new Set(
    stored?.inventory.applicationGatewayV2SubnetIds.map((id) =>
      id.toLowerCase(),
    ),
  );
  function choice(zone: Zone, verb: "create" | "delete", conflict = false) {
    return {
      id: zone.id,
      name: zone.name,
      subnet: zone.subnetId,
      gateway: gateways.has(zone.subnetId.toLowerCase()),
      verb,
      ...(conflict && { conflict }),
    };
  }
  const zones: ReturnType<typeof choice>[] = [];
  const zoneChanges = valueChanges(
    currentZones,
    wantedZones,
    publishedZones && retained
      ? { values: publishedZones, touched: retained.touched("zone") }
      : undefined,
    (current, wanted, published) => {
      // A lifecycle step stays optional even if a later Zone edit conflicts.
      if (wanted && !published) zones.push(choice(wanted, "create", true));
      else if (published && !wanted)
        zones.push(choice(current ?? published, "delete", true));
      else return false;
      return true;
    },
  );
  for (const { value, before } of zoneChanges) {
    if (value && !before) zones.push(choice(value, "create"));
    if (before && !value) zones.push(choice(before, "delete"));
  }
  let internalSpace: string[] | undefined;
  if (!retained || retained.touched("setting").has("internalAddressSpace")) {
    const wanted = inverse?.base_version ?? version;
    const rows = await trx
      .selectFrom("version_translation")
      .select(["version", "internal_address_space"])
      .where("version", "in", [head, wanted, version])
      .execute();
    const spaceAt = (number: number) => [
      {
        id: "internalAddressSpace",
        prefixes: [
          ...(rows.find((r) => r.version === number)?.internal_address_space ??
            defaultInternalAddressSpace),
        ],
      },
    ];
    internalSpace = valueChanges(
      spaceAt(head),
      spaceAt(wanted),
      inverse
        ? {
            values: spaceAt(version),
            touched: new Set(["internalAddressSpace"]),
          }
        : undefined,
    )[0]?.value?.prefixes;
  }
  const folderRevert =
    inverse && folderDecisions
      ? await revertFolders(
          trx,
          inverse,
          head,
          version,
          latest.rules,
          rules,
          folderDecisions,
        )
      : undefined;
  const folderRestore = inverse
    ? folderRevert?.edits
    : await restoreFolders(trx, head, version, latest.rules, rules);
  return {
    folderRestore,
    folderChoices: folderRevert?.choices ?? [],
    rules,
    objects,
    zoneChanges,
    zones,
    subnets,
    internalSpace,
    latest,
    inventory: stored?.inventory,
  };
}

async function restoreFolders(
  db: Kysely<Database>,
  head: number,
  version: number,
  rules: Rule[],
  operations: Operation[],
) {
  const [layout, target] = await Promise.all([
    versionFolders(db, head),
    versionFolders(db, version),
  ]);
  return placeInFolders({ rules, layout }, operations, target);
}

/** Record the Folder of each created or moved Rule, as an edit in the console
 * does: the Folder of a Rule at the edge of a run does not follow from its
 * neighbours. Only what these placements leave open becomes a Folder edit. */
export function placeInFolders(
  current: { rules: Rule[]; layout: FolderLayout },
  operations: Operation[],
  target: FolderLayout,
) {
  if (!current.layout.folders.length && !target.folders.length)
    return undefined;
  for (const op of operations)
    if (op.verb === "create" || op.verb === "move")
      op.placement_folder_id = target.membership[op.value.id] ?? "";
  const placed = materializeFolders(
    current,
    replayRules(current.rules, operations),
    operations.map((op, index) => ({ ...op, revision: index + 1 })),
  );
  const moved = new Set(
    operations.filter((op) => op.verb === "move").map((op) => op.value.id),
  );
  return folderHistoryEdits(current.layout, placed, target, moved);
}

/** The Commit moved Rules but changed no Folder, so each Rule keeps the Folder
 * it has today. A move that would split such a Folder is a conflict. */
function keepFolders(
  rules: Rule[],
  operations: Operation[],
  { membership }: FolderLayout,
) {
  const loose = new Set<string>();
  for (const op of operations) {
    if (op.verb !== "create" && op.verb !== "move") continue;
    const folder = membership[op.value.id];
    if (folder) op.placement_folder_id = folder;
    else loose.add(op.value.id);
  }
  requireWholeFolders(
    replayRules(rules, operations).filter((rule) => !loose.has(rule.id)),
    new Map(Object.entries(membership)),
  );
}

function folderHistoryEdits(
  latest: FolderLayout,
  current: FolderLayout,
  target: FolderLayout,
  movedRules: ReadonlySet<string>,
) {
  const before = new Map(current.folders.map((folder) => [folder.id, folder]));
  const after = new Map(target.folders.map((folder) => [folder.id, folder]));
  const byFolder = (layout: FolderLayout) => {
    const members = new Map<string, string[]>();
    for (const [ruleId, folderId] of Object.entries(layout.membership)) {
      const rules = members.get(folderId) ?? [];
      rules.push(ruleId);
      members.set(folderId, rules);
    }
    for (const rules of members.values()) rules.sort();
    return members;
  };
  const beforeMembers = byFolder(current);
  const afterMembers = byFolder(target);
  const edits = [...new Set([...before.keys(), ...after.keys()])].flatMap(
    (id) => {
      const prior = before.get(id);
      const next = after.get(id);
      const oldMembers = beforeMembers.get(id) ?? [];
      const newMembers = afterMembers.get(id) ?? [];
      // A Folder follows a member that stays in its place. Its new position
      // then only counts the rows above it, and is no move of the Folder.
      // A Folder whose kept members all move goes with them. Rebase needs that
      // move, or it would put the Rules back where the Folder stands.
      const follows = newMembers.some(
        (rule) => current.membership[rule] === id && !movedRules.has(rule),
      );
      const moved =
        !follows &&
        (prior?.position !== next?.position ||
          newMembers.some((rule) => latest.membership[rule] === id));
      if (
        prior?.name === next?.name &&
        !moved &&
        isDeepStrictEqual(oldMembers, newMembers)
      )
        return [];
      const verb = !prior
        ? "create"
        : !next
          ? "delete"
          : moved
            ? "move"
            : "edit";
      return [
        {
          id,
          name: next?.name ?? prior?.name ?? "",
          verb,
          members: [...new Set([...oldMembers, ...newMembers])],
        },
      ];
    },
  );
  return edits.length ? { layout: target, edits } : undefined;
}

async function revertFolders(
  db: Kysely<Database>,
  inverse: CommitSource,
  head: number,
  version: number,
  latest: Rule[],
  operations: Operation[],
  decisions: NonNullable<HistorySelection["folders"]>,
) {
  const [parent, published] = await Promise.all([
    versionFolders(db, inverse.base_version),
    versionFolders(db, version),
  ]);
  if (isDeepStrictEqual(parent, published)) {
    // Moves need the order, so `latest` then holds every Rule of the head.
    if (operations.some((op) => op.verb === "move"))
      keepFolders(latest, operations, await versionFolders(db, head));
    return undefined;
  }
  const [parentBase, headBase, current, movedRows] = await Promise.all([
    baseline(db, inverse.base_version),
    baseline(db, head),
    versionFolders(db, head),
    sql<{ folder_id: string }>`select distinct folder_id from folder_operation
      where set_id=${inverse.set_id} and revision<=${inverse.revision} and verb='move'`.execute(
      db,
    ),
  ]);
  const moved = new Set(movedRows.rows.map((row) => row.folder_id));
  const publishedNames = new Map(
    published.folders.map((folder) => [folder.id, folder.name]),
  );
  const touched = new Set(moved);
  for (const folder of parent.folders)
    if (publishedNames.get(folder.id) !== folder.name) touched.add(folder.id);
  const parentIds = new Set(parent.folders.map((folder) => folder.id));
  for (const folder of published.folders)
    if (!parentIds.has(folder.id)) touched.add(folder.id);
  if (head > version && touched.size) {
    const later = (
      await sql<{
        folder_id: string;
      }>`select f.folder_id from folder_operation f
      join version_commit c on c.set_id=f.set_id and f.revision<=c.revision
      where c.number>${version} and c.number<=${head} and f.verb='move'
        and f.folder_id=any(${[...touched]}::text[]) limit 1`.execute(db)
    ).rows[0];
    if (later) throw new HistoryConflict(later.folder_id);
  }
  const { choices, layout } = revertFolderLayout(
    { layout: parent, rules: parentBase.rules },
    published,
    { layout: current, rules: headBase.rules },
    replayRules(headBase.rules, operations),
    moved,
    decisions,
  );
  return {
    choices,
    edits: placeInFolders(
      { rules: headBase.rules, layout: current },
      operations,
      layout,
    ),
  };
}

type Plan = Awaited<ReturnType<typeof historyPlan>>;
type VersionVisibility = Awaited<ReturnType<typeof versionVisibility>>;

async function historyScopes(
  trx: Kysely<Database>,
  head: number,
  action: HistoryAction,
  plan: Plan,
  zoneOps: Plan["zoneChanges"],
) {
  const scopes = zoneScopes(
    zoneOps.flatMap((op) => [
      ...(op.before ? [op.before] : []),
      ...(op.value ? [op.value] : []),
    ]),
  );
  if (plan.internalSpace) scopes.push("instance");
  const folderEdits = plan.folderRestore?.edits ?? [];
  if (folderEdits.some((edit) => !edit.members.length)) scopes.push("instance");
  if (!plan.rules.length && !plan.objects.length && !folderEdits.length)
    return scopes;
  // Revert reads only the retained keys when planning. On submission, enrich
  // the affected Rules with Zone geometry, Address groups and Object users.
  const context =
    action === "restore"
      ? plan.latest
      : await baseline(trx, head, {
          ids: [],
          ruleOrder: false,
          kinds: [
            "zone",
            "address",
            ...(plan.objects.length
              ? ["rule", "serviceGroup"]
              : folderEdits.length
                ? ["rule"]
                : []),
          ],
        });
  const inventory =
    plan.inventory ??
    (
      await trx
        .selectFrom("version_translation")
        .select("inventory")
        .where("version", "=", head)
        .executeTakeFirst()
    )?.inventory;
  const ids = plan.objects.map((o) => o.id);
  const touched = new Set(plan.rules.map((r) => r.value.id));
  const folderMembers = new Set(folderEdits.flatMap((edit) => edit.members));
  const before = [
    ...plan.latest.rules.filter((r) => touched.has(r.id)),
    ...context.rules.filter(
      (r) => folderMembers.has(r.id) && !touched.has(r.id),
    ),
    ...usersOfObjects(context, context.rules, ids),
  ];
  scopes.push(...editScopes(context, before, inventory));
  const zones = new Map(context.zones.map((z) => [z.id, z]));
  for (const op of zoneOps) {
    if (op.value) zones.set(op.id, op.value);
    else zones.delete(op.id);
  }
  const candidate = {
    ...context,
    zones: [...zones.values()],
    addresses: [...context.addresses],
    services: [...context.services],
    serviceGroups: [...context.serviceGroups],
  };
  for (const op of plan.objects)
    applyObject(candidate, op.kind, op.id, op.value ?? null);
  const after = [
    ...plan.rules.filter((r) => r.verb !== "delete").map((r) => r.value),
    ...usersOfObjects(
      candidate,
      context.rules.filter((r) => !touched.has(r.id)),
      ids,
    ),
  ];
  return [...scopes, ...editScopes(candidate, after, inventory)];
}

/** A prepared draft makes its person the Author of every operation, and Authors
 * read what they edit. Check what the plan replaces against the latest Version
 * and what it brings back against the Version that held it. Optional Zone steps
 * count only once chosen. */
function touchesHidden(
  plan: Plan,
  { before, after }: Record<"before" | "after", VersionVisibility>,
) {
  const kinds = {
    addresses: "address",
    services: "service",
    serviceGroups: "serviceGroup",
  } as const;
  return (
    // Only Roles in the instance Scope read the Internal address space.
    !!plan.internalSpace ||
    plan.rules.some(
      ({ verb, value }) =>
        (verb !== "create" && !before.rules.has(value.id)) ||
        ((verb === "create" || verb === "edit") && !after.rules.has(value.id)),
    ) ||
    plan.objects.some(({ kind, id, before: prior, value }) => {
      const entry = { kind: kinds[kind], id };
      return (
        (prior && !before.allows({ ...entry, value: prior })) ||
        (value && !after.allows({ ...entry, value }))
      );
    })
  );
}

/** Whether the draft would hold a Folder change that this person could not make
 * through the Folder actions, or would show them a hidden Folder. */
async function touchesHiddenFolder(
  trx: Kysely<Database>,
  head: number,
  source: number,
  plan: Plan,
  { before, after }: Record<"before" | "after", VersionVisibility>,
  latest: () => Promise<Rule[]>,
) {
  if (
    plan.folderChoices.some(
      ({ former }) => !former.some((id) => after.rules.has(id)),
    )
  )
    return true;
  const placing = plan.rules.some((op) => op.verb !== "edit");
  if (!plan.folderRestore && !placing) return false;
  const current = await versionFolders(trx, head);
  let next = plan.folderRestore?.layout;
  if (!next) {
    const rules = await latest();
    next = materializeFolders(
      { rules, layout: current },
      replayRules(rules, plan.rules),
      plan.rules.map((op, index) => ({ ...op, revision: index + 1 })),
    );
  }
  return changesHiddenFolder(
    { layout: current, visible: before.rules },
    next,
    { layout: await versionFolders(trx, source), visible: after.rules },
    new Set(
      plan.rules.filter((op) => op.verb === "create").map((op) => op.value.id),
    ),
  );
}

/** The refusal of a history draft whose Objects leave an External ASG object
 * and a Managed ASG on an ASG that Version `head` does not pair. */
async function historyPairRefusal(
  trx: Kysely<Database>,
  head: number,
  objects: Plan["objects"],
) {
  if (!objects.some((o) => o.kind === "addresses")) return undefined;
  const { addresses } = await baseline(trx, head, {
    ids: [],
    ruleOrder: false,
    kinds: ["address"],
  });
  const after = new Map(addresses.map((a) => [a.id, a]));
  for (const op of objects) {
    if (op.kind !== "addresses") continue;
    if (op.value) after.set(op.id, op.value as (typeof addresses)[number]);
    else after.delete(op.id);
  }
  return asgPairRefusal(addresses, [...after.values()], "asgId");
}

export async function historyDraft(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor & { name: string },
  version: number,
  action: HistoryAction,
  selection?: HistorySelection,
  ownSubnets: readonly string[] = [],
) {
  const report = { instance: false };
  try {
    const author = actor.id;
    const scope = { db, tenant, actor };
    const mode = selection ? "draft" : "read";
    return await withCoverage(scope, mode, async (trx, access, record) => {
      const { instance } = access;
      report.instance = instance;
      if (!hasRole(access.grants, "editor"))
        return { status: 403, body: { reason: "editorRequired" } } as const;
      const owner = { tenant_id: tenant, owner_id: author };
      const active = await trx
        .selectFrom("current_change_set")
        .select("set_id")
        .where((eb) => eb.and(owner))
        .executeTakeFirst();
      if (active?.set_id)
        return { status: 409, body: { reason: "activeDraft" } } as const;
      const { number: head } = await trx
        .selectFrom("rule_base_version")
        .select("number")
        .orderBy("number", "desc")
        .limit(1)
        .executeTakeFirstOrThrow();
      if (selection && selection.head !== head)
        return { status: 409, body: { reason: "headChanged" } } as const;
      const source = (
        await sql<
          { set_id: null; base_version: null; revision: null } | CommitSource
        >`
        select c.set_id,s.base_version,c.revision from rule_base_version v
        left join version_commit c on c.number=v.number left join change_set s on s.id=c.set_id
        where v.number=${version} and (c.set_id is null or s.tenant_id=${tenant})`.execute(
          trx,
        )
      ).rows[0];
      if (!source)
        return { status: 404, body: { reason: "unknownVersion" } } as const;
      const inverse =
        action === "revert" && source.set_id !== null ? source : undefined;
      if (
        (action === "revert" && !inverse) ||
        (action === "restore" && version === head)
      )
        return { status: 409, body: { reason: "noChanges" } } as const;
      const visibility = instance
        ? undefined
        : {
            before: await versionVisibility(trx, access, tenant, author, head),
            after: await versionVisibility(
              trx,
              access,
              tenant,
              author,
              inverse?.base_version ?? version,
            ),
          };
      const plan = await historyPlan(
        trx,
        version,
        head,
        inverse,
        selection?.folders ?? {},
        visibility?.before.rules,
      );
      const { rules, objects, zoneChanges, zones, subnets, internalSpace } =
        plan;
      const created = new Set(
        rules.filter((op) => op.verb === "create").map((op) => op.value.id),
      );
      const canReadRule = (id: string) =>
        !visibility || visibility.before.rules.has(id) || created.has(id);
      const readableZones = new Set(
        zoneChanges.flatMap(({ id, before, value }) =>
          [before, value].every((z) => !z || access.canReadZone(z)) ? [id] : [],
        ),
      );
      if (
        visibility &&
        (touchesHidden(plan, visibility) ||
          (await touchesHiddenFolder(
            trx,
            head,
            inverse?.base_version ?? version,
            plan,
            visibility,
            async () =>
              (inverse ? await baseline(trx, head) : plan.latest).rules,
          )) ||
          zoneChanges.some(
            (c) =>
              !readableZones.has(c.id) &&
              ((c.before && c.value) || selection?.zoneIds.includes(c.id)),
          ))
      )
        return { status: 403, body: { reason: "hiddenContent" } } as const;
      if (
        selection &&
        (plan.folderChoices.some(
          (choice) => !Object.hasOwn(selection.folders ?? {}, choice.id),
        ) ||
          Object.keys(selection.folders ?? {}).some(
            (id) => !plan.folderChoices.some((choice) => choice.id === id),
          ))
      )
        return { status: 409, body: { reason: "historyConflict" } } as const;
      const expired = rules.find(
        (op) =>
          (op.verb === "create" || op.verb === "edit") && pastExpiry(op.value),
      );
      if (expired)
        return {
          status: 422,
          body: {
            reason: "pastExpiry",
            ...(instance && { id: expired.value.id }),
          },
        } as const;
      const reinstated = zoneChanges.flatMap((c) =>
        c.value && !c.before ? [c.value] : [],
      );
      const excluded = await excludedToolSubnets(
        trx,
        tenant,
        reinstated,
        ownSubnets,
      );
      const blocked = zones.filter(
        (z) => z.verb === "create" && excluded.has(z.subnet.toLowerCase()),
      );
      const unavailable = blocked.find((z) =>
        selection?.zoneIds.includes(z.id),
      );
      if (unavailable)
        return {
          status: 409,
          body: {
            reason: "candidateUnavailable",
            ...(instance && { id: unavailable.subnet }),
          },
        } as const;
      if (!selection) {
        const edits =
          rules.length +
          objects.length +
          zoneChanges.filter((c) => c.before && c.value).length +
          Number(!!internalSpace) +
          (plan.folderRestore?.edits.length ?? 0);
        return {
          status: 200,
          body: {
            head,
            zones: zones
              .filter((z) => !blocked.includes(z))
              .map((z) =>
                readableZones.has(z.id)
                  ? z
                  : {
                      id: z.id,
                      name: z.name,
                      verb: z.verb,
                      conflict: z.conflict,
                    },
              ),
            ...(plan.folderChoices.length && {
              folders: plan.folderChoices.map(({ id, name, members }) => ({
                id,
                name,
                count: members.filter(canReadRule).length,
              })),
            }),
            hasEdits: edits > 0,
            edits,
          },
        } as const;
      }
      if (selection.zoneIds.some((id) => !zones.some((z) => z.id === id)))
        return { status: 409, body: { reason: "headChanged" } } as const;
      const conflict = zones.find(
        (z) => z.conflict && selection.zoneIds.includes(z.id),
      );
      if (conflict) throw new HistoryConflict(conflict.id);
      const zoneOps = zoneChanges.filter(
        (c) => (c.before && c.value) || selection.zoneIds.includes(c.id),
      );
      for (const c of zoneOps) {
        if (
          c.value &&
          !c.before &&
          !subnets.has(c.value.subnetId.toLowerCase())
        )
          return {
            status: 409,
            body: {
              reason: "missingSubnet",
              ...(access.canReadZone(c.value) && { id: c.value.subnetId }),
            },
          } as const;
      }
      if (
        !rules.length &&
        !objects.length &&
        !zoneOps.length &&
        !internalSpace &&
        !plan.folderRestore
      )
        return { status: 409, body: { reason: "noChanges" } } as const;
      const paired = await historyPairRefusal(trx, head, objects);
      if (paired) return paired;
      const set = await writeHistoryDraft(
        trx,
        tenant,
        author,
        author,
        action,
        version,
        head,
        plan,
        zoneOps,
      );
      await setCurrentRevision(trx, owner, set);
      record({
        tenantId: tenant,
        actorId: actor.id,
        actor: actor.name,
        kind: "changeSets",
        action: action === "restore" ? "restoreVersion" : "revertCommit",
        setId: set.id,
        subject: "V" + String(version) + " on V" + String(head),
        reason:
          "Selected Zone IDs " + JSON.stringify([...selection.zoneIds].sort()),
        scopes: await historyScopes(trx, head, action, plan, zoneOps),
        result: "success",
      });
      return {
        status: 201,
        body: { setId: set.id, revision: set.revision },
      } as const;
    });
  } catch (error) {
    if (error instanceof HistoryConflict)
      return {
        status: 409,
        body: report.instance
          ? { reason: "historyConflict", id: error.message }
          : { reason: "historyConflict" },
      } as const;
    throw error;
  }
}

async function writeHistoryDraft(
  trx: Kysely<Database>,
  tenant: string,
  ownerId: string,
  author: string,
  action: HistoryAction,
  version: number,
  head: number,
  plan: Plan,
  zoneOps: Plan["zoneChanges"],
  description?: string,
) {
  const owner = { tenant_id: tenant, owner_id: ownerId };
  const { rules, objects, internalSpace } = plan;
  const set = await trx
    .insertInto("change_set")
    .values({
      ...owner,
      ...(description && { description }),
      base_version: head,
      history_action: action,
      history_version: version,
    })
    .returning(["id", "revision"])
    .executeTakeFirstOrThrow();
  const common = {
    set_id: set.id,
    author_tenant: tenant,
    author_id: author,
  };

  if (internalSpace)
    await trx
      .insertInto("internal_space_operation")
      .values({
        ...common,
        revision: ++set.revision,
        prefixes: internalSpace,
      })
      .execute();
  for (let i = 0; i < objects.length; i += 500) {
    await trx
      .insertInto("object_operation")
      .values(
        objects.slice(i, i + 500).map(({ id, kind, before, value }) => ({
          ...common,
          revision: ++set.revision,
          object_id: id,
          kind,
          verb: !value
            ? ("delete" as const)
            : before
              ? ("edit" as const)
              : ("create" as const),
          value: value ? JSON.stringify(value) : null,
        })),
      )
      .execute();
  }
  await appendRuleOperations(trx, set, { tenant, id: author }, rules);
  if (plan.folderRestore) {
    const layout = JSON.stringify(plan.folderRestore.layout);
    for (const edit of plan.folderRestore.edits)
      await sql`insert into folder_operation(set_id,revision,folder_id,name,verb,layout,members,author_id)
        values(${set.id},${++set.revision},${edit.id},${edit.name},${edit.verb},${layout}::jsonb,${edit.members},${author})`.execute(
        trx,
      );
  }
  for (const c of zoneOps) {
    await trx
      .insertInto("zone_operation")
      .values({
        ...common,
        zone_id: c.id,
        revision: ++set.revision,
        verb: c.value ? (c.before ? "edit" : "reinstate") : "remove",
        value: JSON.stringify(c.value ?? c.before),
        pins: "{}",
      })
      .execute();
  }
  return set;
}

// Build the inverse against its own Version. Normal Rebase preserves conflicts
// with later publications and queues the same Preview as a manual Revert.
export async function prepareEmergencyRevert(
  trx: Kysely<Database>,
  tenant: string,
  source: CommitSource,
  owner: string,
  version: number,
  record: (event: AuditEvent) => void,
  ownSubnets: readonly string[],
) {
  await publicationLock.execute(trx);
  const plan = await historyPlan(trx, version, version, source, {});
  const reinstated = plan.zoneChanges.flatMap((c) =>
    c.value && !c.before ? [c.value] : [],
  );
  {
    const excluded = await excludedToolSubnets(
      trx,
      tenant,
      reinstated,
      ownSubnets,
    );
    if (reinstated.some((z) => excluded.has(z.subnetId.toLowerCase()))) return;
  }
  const head = await trx
    .selectFrom("rule_base_version")
    .select("number")
    .orderBy("number", "desc")
    .executeTakeFirstOrThrow();
  // On a later Version, Rebase records such a pair as an Object conflict.
  if (head.number === version) {
    const paired = await historyPairRefusal(trx, version, plan.objects);
    if (paired) return paired;
  }
  const actor = revertPublisher;
  await trx
    .insertInto("user_preferences")
    .values({ tenant_id: tenant, object_id: actor.id })
    .onConflict((c) => c.columns(["tenant_id", "object_id"]).doNothing())
    .execute();
  const set = await writeHistoryDraft(
    trx,
    tenant,
    owner,
    actor.id,
    "revert",
    version,
    head.number,
    plan,
    plan.zoneChanges,
    "Revert V" + String(version),
  );
  await trx
    .updateTable("change_set")
    .set({ revision: set.revision })
    .where("id", "=", set.id)
    .execute();
  if (head.number > version) {
    const latest = await baseline(trx, head.number);
    const { inventory, internal_address_space } = await trx
      .selectFrom("version_translation")
      .select(["inventory", "internal_address_space"])
      .where("version", "=", head.number)
      .executeTakeFirstOrThrow();
    await rebaseOpenSets(
      trx,
      head.number,
      {
        ...latest,
        internalAddressSpace: [
          ...(internal_address_space ?? defaultInternalAddressSpace),
        ],
      },
      inventory,
      actor,
      record,
      { id: set.id, inverseBase: version },
    );
  }
  await sql`insert into change_set_submission(set_id,revision,policy_pending,submitted_by)
    select id,revision,true,${actor.id} from change_set where id=${set.id}`.execute(
    trx,
  );
  record({
    tenantId: tenant,
    actorId: actor.id,
    actor: actor.name,
    kind: "changeSets",
    action: "revertCommit",
    setId: set.id,
    subject: "V" + String(version),
    reason: "Emergency Commit rejected",
    result: "success",
    scopes: await historyScopes(trx, version, "revert", plan, plan.zoneChanges),
  });
  return set.id;
}
