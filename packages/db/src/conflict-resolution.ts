import { bindWorkloads, workloadReader } from "./managed-asg.js";
import {
  asgPairRefusal,
  newExternalAsgBinding,
  observedExternalAsg,
} from "./external-asg.js";
import {
  afterFolder,
  folderOperations,
  materializeFolders,
  planFolderEdit,
  restoreFolderHeaders,
  versionFolders,
  type FolderEdit,
} from "./folder-layout.js";
import { appendRuleOperations } from "./rule-edits.js";
import { changeSetScopes } from "./audit-log.js";
import { rebaseScopes } from "./edit-audit-scopes.js";
import { missingEditorScopes, type AccessActor } from "./access.js";
import { hasRole } from "@nsgfw/model/access";
import { withCoverage, type CoverageAccess } from "./coverage-access.js";
import { currentSet, draftVisibility } from "./draft-visibility.js";
import { versionVisibility } from "./version-visibility.js";
import { sql } from "kysely";
import {
  defaultInternalAddressSpace,
  ruleSchema,
  type Rule,
  type RuleBase,
} from "@nsgfw/model";
import { baseline } from "./rule-edits.js";
import { applyObject, prepareObject, type Collection } from "./object-edits.js";
import {
  archiveOperations,
  objectOperations,
  ruleOperations,
} from "./effective-operations.js";
import {
  conflictsFor,
  advanceDraft,
  replaceRuleOperations,
  reviewPositions,
  rebaseCandidate,
  type Db,
  type Conflict,
  type OpenSet,
} from "./rebase.js";
import { isChangeSetAuthor, lockSelection } from "./change-sets.js";
import { normalizeRules, type AuthoredOperation } from "./rebase-rules.js";
import { replayRules, planRuleOperations } from "./rule-operations.js";
import { zoneOperations, replayZones } from "./zone-onboarding.js";

export interface Resolution {
  token: string;
  revision: number;
  choice: "ours" | "theirs" | "edit" | "above" | "below" | "confirm";
  value?: unknown;
}
type Owner = { tenant: string; id: string };

export async function readConflicts(
  trx: Db,
  owner: Owner,
  access: CoverageAccess,
) {
  const set = await currentSet(trx, owner, hasRole(access.grants, "editor"));
  if (!set) return null;
  const conflicts = await conflictsFor(trx, set.id);
  const view = await draftVisibility(trx, access, owner, set);
  const { rules, visible } = view;
  const byId = new Map(rules.map((r) => [r.id, r]));
  function alternatives(c: Conflict) {
    if (c.kind !== "position") return null;
    const rule = byId.get(c.entity_id),
      peer = byId.get(c.peer);
    function neighbourhood(above: boolean) {
      if (!rule || !peer) return [];
      const order = positionChoice(rules, rule, peer, above);
      const a = order.indexOf(rule),
        b = order.indexOf(peer);
      return order.flatMap((r, i) =>
        visible.has(r.id) && Math.min(Math.abs(i - a), Math.abs(i - b)) <= 1
          ? [{ number: i + 1, name: r.name, id: r.id }]
          : [],
      );
    }
    const label = (r: Rule | undefined) =>
      r ? { id: r.id, name: r.name, action: r.action } : null;
    return {
      rule: label(rule),
      peer: label(peer),
      above: neighbourhood(true),
      below: neighbourhood(false),
    };
  }
  const reports = [];
  const histories = new Map<
    number,
    Awaited<ReturnType<typeof versionVisibility>>
  >();
  async function visibleAt(version: number, id: string) {
    let history = histories.get(version);
    if (!history) {
      history = await versionVisibility(
        trx,
        access,
        owner.tenant,
        owner.id,
        version,
      );
      histories.set(version, history);
    }
    return history.rules.has(id);
  }
  for (const f of conflicts) {
    if (!(await canReadConflict(f, view, access, visibleAt))) continue;
    const restricted: ("base" | "theirs" | "ours")[] = [];
    const item = { ...f, position: alternatives(f) };
    if (!access.instance && f.kind === "zone") {
      for (const key of ["base", "theirs", "ours"] as const) {
        const value = item[key];
        if (
          value &&
          typeof value === "object" &&
          "environmentId" in value &&
          !access.canReadZone(value)
        ) {
          restricted.push(key);
          item[key] = null;
        }
      }
    }
    if (f.kind === "folder") {
      for (const key of ["base", "theirs", "ours"] as const) {
        const value = item[key];
        if (
          !value ||
          typeof value !== "object" ||
          !("members" in value) ||
          !Array.isArray(value.members)
        )
          continue;
        const { members, ...summary } = value as Extract<
          Conflict["ours"],
          { moved: boolean }
        >;
        if (
          !access.instance &&
          members.length &&
          !members.some((id) => view.visible.has(id))
        ) {
          restricted.push(key);
          item[key] = null;
        } else item[key] = { ...summary, members: [] };
      }
    }
    if (!access.instance && f.kind === "rule") {
      if (f.base && !(await visibleAt(f.base_version, f.entity_id))) {
        restricted.push("base");
        item.base = null;
      }
      if (f.theirs && !(await visibleAt(f.theirs_version, f.entity_id))) {
        restricted.push("theirs");
        item.theirs = null;
      }
    }
    reports.push({ ...item, ...(restricted.length && { restricted }) });
  }
  return {
    setId: set.id,
    revision: set.revision,
    token: JSON.stringify([set.token, set.base_version]),
    baseVersion: set.base_version,
    conflicts: reports,
  };
}

async function canReadConflict(
  f: Conflict,
  view: Awaited<ReturnType<typeof draftVisibility>>,
  access: CoverageAccess,
  visibleAt: (version: number, id: string) => Promise<boolean>,
) {
  if (f.kind === "setting") return access.instance;
  if (access.instance) return true;
  if (f.kind === "object") {
    const readable = workloadReader(view.allZones, access);
    return [f.base, f.ours, f.theirs].every(
      (v) =>
        !v ||
        typeof v !== "object" ||
        !("workloads" in v) ||
        v.workloads.every(readable),
    );
  }
  if (f.kind === "folder") {
    for (const [value, version] of [
      [f.ours, undefined],
      [f.theirs, f.theirs_version],
      [f.base, f.base_version],
    ] as const) {
      if (!value || typeof value !== "object" || !("moved" in value)) continue;
      if (!value.members.length) return true;
      for (const id of value.members)
        if (
          view.visible.has(id) ||
          (version !== undefined && (await visibleAt(version, id)))
        )
          return true;
    }
    return false;
  }
  if (f.kind === "zone")
    return [f.base, f.ours, f.theirs].some(
      (v) =>
        v &&
        typeof v === "object" &&
        "environmentId" in v &&
        access.canReadZone(v),
    );
  if (f.kind === "position")
    return view.visible.has(f.entity_id) && view.visible.has(f.peer);
  if (view.visible.has(f.entity_id)) return true;
  return (
    f.ours === null &&
    ((await visibleAt(f.base_version, f.entity_id)) ||
      (await visibleAt(f.theirs_version, f.entity_id)))
  );
}

function positionChoice(rules: Rule[], rule: Rule, peer: Rule, above: boolean) {
  if (rules.indexOf(rule) < rules.indexOf(peer) === above) return rules;
  const result = rules.filter((r) => r !== rule);
  result.splice(result.indexOf(peer) + Number(!above), 0, rule);
  return result;
}

function replaceRuleAt(
  rules: Rule[],
  head: Rule[],
  id: string,
  value: Rule | null,
) {
  const result = rules.filter((r) => r.id !== id);
  if (!value) return result;
  let index = rules.findIndex((r) => r.id === id);
  if (index < 0) {
    const here = new Set(result.map((r) => r.id));
    const preceding = head
      .slice(
        0,
        head.findIndex((r) => r.id === id),
      )
      .reverse()
      .find((r) => here.has(r.id));
    index = preceding ? result.findIndex((r) => r.id === preceding.id) + 1 : 0;
  }
  result.splice(index, 0, value);
  return result;
}

async function resolveRule(
  db: Db,
  set: OpenSet,
  owner: Owner,
  conflict: Conflict,
  request: Resolution,
) {
  const head = await baseline(db, set.base_version),
    ops = await ruleOperations(db, set.id);
  let rules = replayRules(head.rules, ops);
  const content = new Map<string, AuthoredOperation>(),
    placements = new Map<string, AuthoredOperation>();
  for (const op of ops) {
    if (op.verb !== "move") content.set(op.rule_id, op);
    if (op.verb === "move" || op.verb === "create")
      placements.set(op.rule_id, op);
  }
  const id = conflict.entity_id;
  function authored(
    verb: AuthoredOperation["verb"],
    value: Rule,
  ): AuthoredOperation {
    return {
      verb,
      value,
      previous_id: null,
      next_id: null,
      author_id: owner.id,
      author_tenant: owner.tenant,
    };
  }
  if (conflict.kind === "position") {
    const rule = rules.find((r) => r.id === id),
      peer = rules.find((r) => r.id === conflict.peer);
    if (!rule || !peer) return request.choice === "confirm" ? 200 : 422;
    if (request.choice !== "above" && request.choice !== "below") return 422;
    const { membership } = materializeFolders(
      { rules: head.rules, layout: await versionFolders(db, set.base_version) },
      rules,
      ops,
      (await folderOperations(db, set.id)).at(-1),
    );
    const order = positionChoice(rules, rule, peer, request.choice === "above");
    const index = order.indexOf(rule);
    const folderOf = (other: Rule | undefined) => other && membership[other.id];
    const [left, right] = [order[index - 1], order[index + 1]].map(folderOf);
    const own = membership[id];
    // The Rule keeps its Folder while it still borders on it. Between two
    // members of another Folder it joins that one, as in an ordinary move.
    const folder =
      order === rules || (own && (left === own || right === own))
        ? own
        : left === right
          ? left
          : undefined;
    rules = order;
    placements.set(id, {
      ...authored("move", rule),
      placement_folder_id: folder ?? "",
    });
  } else {
    const committed = head.rules.find((r) => r.id === id) ?? null;
    let chosen = rules.find((r) => r.id === id) ?? null;
    if (request.choice === "theirs") {
      chosen = committed;
      content.delete(id);
      if (!chosen || !conflict.base) placements.delete(id);
    } else if (request.choice === "edit") {
      const parsed = ruleSchema.safeParse(request.value);
      if (!parsed.success || parsed.data.id !== id) return 422;
      const catalog = structuredClone(head);
      catalog.zones = replayZones(head.zones, await zoneOperations(db, set.id));
      for (const o of await objectOperations(db, set.id))
        applyObject(catalog, o.kind, o.object_id, o.value);
      const valid = planRuleOperations(rules, catalog, new Set(), {
        verb: chosen ? "edit" : "create",
        id,
        value: parsed.data,
      });
      if ("status" in valid) return valid.status;
      chosen = parsed.data;
      content.set(id, authored(committed ? "edit" : "create", chosen));
    } else if (request.choice !== "ours") return 422;
    rules = replaceRuleAt(rules, head.rules, id, chosen);
    // Taking a concurrent insertion also accepts its position unless a
    // separate explicit local placement still needs to be applied.
    if (request.choice === "theirs" && chosen && !placements.has(id)) {
      const opsWithout = normalizeRules(head.rules, rules, content, placements);
      rules = replayRules(head.rules, opsWithout);
    }
  }
  await replaceRuleOperations(
    db,
    set,
    normalizeRules(head.rules, rules, content, placements),
  );
  return 200;
}

async function resolveFolder(
  trx: Db,
  set: OpenSet,
  owner: Owner,
  access: CoverageAccess,
  conflict: Conflict,
  choice: Resolution["choice"],
) {
  if (choice !== "ours" && choice !== "theirs") return 422;
  const remote = conflict.theirs;
  const own = conflict.ours;
  const deletion = !conflict.peer && (own === null || remote === null);
  if (deletion && conflict[choice] !== null) {
    await sql`select set_config('nsgfw.folder_layout_edit',${set.id},true)`.execute(
      trx,
    );
    return 200;
  }
  if (!deletion && choice === "ours") return 200;
  const id = conflict.entity_id;
  const [head, ops, prior, view, current] = await Promise.all([
    baseline(trx, set.base_version),
    ruleOperations(trx, set.id),
    folderOperations(trx, set.id),
    draftVisibility(trx, access, owner, set),
    versionFolders(trx, set.base_version),
  ]);
  const state = materializeFolders(
    { rules: head.rules, layout: current },
    view.rules,
    ops,
    prior.at(-1),
  );
  if (deletion) {
    const plan = await planFolderEdit(
      trx,
      state,
      view.rules,
      { token: "", verb: "folder", action: "remove", id },
      view.visible,
    );
    if (plan.status !== undefined) return plan.status;

    let layout = plan.next;
    if (
      remote === null &&
      own &&
      typeof own === "object" &&
      "moved" in own &&
      own.moved
    ) {
      const moves = ops.filter(
        (op) => op.verb === "move" && op.placement_folder_id === id,
      );
      if (moves.some((op) => !view.visible.has(op.rule_id))) return 403;
      if (moves.length) {
        const removing = new Set(moves);
        const retained = ops.filter((op) => !removing.has(op));
        const rules = replayRules(head.rules, retained);
        await replaceRuleOperations(trx, set, retained);
        layout = restoreFolderHeaders(
          plan.next,
          view.rules,
          rules,
          new Map(plan.next.folders.map((folder) => [folder.id, folder])),
          new Map(Object.entries(plan.next.membership)),
          new Map(),
        );
      }
    }
    await sql`insert into folder_operation(set_id,revision,folder_id,name,verb,layout,members,author_id)
      values(${set.id},${++set.revision},${id},${plan.name},'delete',${JSON.stringify(layout)}::jsonb,${plan.members},${owner.id})`.execute(
      trx,
    );
    return 200;
  }
  if (
    !remote ||
    typeof remote !== "object" ||
    !("moved" in remote) ||
    !own ||
    typeof own !== "object" ||
    !("moved" in own)
  )
    return 422;
  let rules = view.rules;
  let layout = state;
  const edits: FolderEdit[] = conflict.peer
    ? [
        {
          token: "",
          verb: "folder",
          action: "place",
          ids: [conflict.peer],
          folderId: remote.id === "ungrouped" ? null : remote.id,
        },
      ]
    : [{ token: "", verb: "folder", action: "rename", id, name: remote.name }];
  if (own.moved) {
    const before = afterFolder(current, head.rules, id).find((candidate) =>
      candidate.kind === "folder"
        ? layout.folders.some((folder) => folder.id === candidate.id)
        : rules.some((rule) => rule.id === candidate.id),
    );
    edits.push({
      token: "",
      verb: "folder",
      action: "move",
      id,
      ...(before && { before }),
    });
  }
  const planned = [];
  for (const edit of edits) {
    const plan = await planFolderEdit(trx, layout, rules, edit, view.visible);
    if (plan.status !== undefined) return plan.status;
    if (!plan.changed) continue;
    if (plan.operations.some((op) => !view.visible.has(op.value.id)))
      return 403;
    planned.push(plan);
    layout = plan.next;
    rules = replayRules(rules, plan.operations);
  }
  for (const plan of planned) {
    await appendRuleOperations(trx, set, owner, plan.operations);
    await sql`insert into folder_operation(set_id,revision,folder_id,name,verb,layout,members,author_id)
      values(${set.id},${++set.revision},${plan.id},${plan.name},${plan.verb},${JSON.stringify(plan.next)}::jsonb,${plan.members},${owner.id})`.execute(
      trx,
    );
  }
  return 200;
}

export function resolveConflict(
  db: Db,
  owner: Owner & AccessActor & { name: string },
  conflictId: string,
  request: Resolution,
) {
  const scope = { db, tenant: owner.tenant, actor: owner };
  return withCoverage(scope, "existing", async (trx, access, record) => {
    if (!hasRole(access.grants, "editor")) return 403;
    await lockSelection(trx, owner);
    const set = await currentSet(trx, owner, hasRole(access.grants, "editor"));
    if (!set) return 404;
    if (!(await isChangeSetAuthor(trx, set.id, owner.id, true))) return 403;
    if (
      set.revision !== request.revision ||
      JSON.stringify([set.token, set.base_version]) !== request.token
    )
      return 409;
    const conflict = (await conflictsFor(trx, set.id)).find(
      (c) => c.id === conflictId,
    );
    if (!conflict) return 404;
    if (
      !access.instance &&
      !(await canReadConflict(
        conflict,
        await draftVisibility(trx, access, owner, set),
        access,
        async (version, id) =>
          (
            await versionVisibility(
              trx,
              access,
              owner.tenant,
              owner.id,
              version,
            )
          ).rules.has(id),
      ))
    )
      return 404;
    const id = conflict.entity_id;
    if (conflict.kind === "zone") {
      const values = [conflict.theirs, conflict.ours, conflict.base].flatMap(
        (v) => (v && typeof v === "object" && "environmentId" in v ? [v] : []),
      );
      if (
        (
          await missingEditorScopes(
            trx,
            owner.tenant,
            access.grants,
            [id],
            values,
          )
        ).length
      )
        return 403;
    }
    if (conflict.kind === "rule" || conflict.kind === "position") {
      const status = await resolveRule(trx, set, owner, conflict, request);
      if (status !== 200) return status;
    } else if (conflict.kind === "setting") {
      if (!hasRole(access.grants, "editor", ["instance"])) return 403;
      if (request.choice === "theirs")
        await archiveOperations(
          trx,
          "internal_space",
          set.id,
          set.base_version,
          set.revision + 1,
        );
      else if (request.choice !== "ours") return 422;
    } else if (conflict.kind === "folder") {
      const status = await resolveFolder(
        trx,
        set,
        owner,
        access,
        conflict,
        request.choice,
      );
      if (status !== 200) return status;
      if (
        !conflict.peer &&
        (conflict.ours === null ||
          (conflict.ours &&
            typeof conflict.ours === "object" &&
            "moved" in conflict.ours &&
            !conflict.ours.moved))
      )
        await sql`select set_config('nsgfw.folder_layout_edit',${set.id},true)`.execute(
          trx,
        );
    } else if (request.choice === "theirs") {
      await archiveOperations(
        trx,
        conflict.kind,
        set.id,
        set.base_version,
        set.revision + 1,
        id,
      );
    } else if (request.choice === "edit" && conflict.kind === "object") {
      const base = await baseline(trx, set.base_version);
      base.rules = replayRules(base.rules, await ruleOperations(trx, set.id));
      base.zones = replayZones(base.zones, await zoneOperations(trx, set.id));
      const kinds: Collection[] = ["addresses", "services", "serviceGroups"];
      const remote = kinds.find((k) => base[k].some((o) => o.id === id));
      for (const o of await objectOperations(trx, set.id))
        if (o.object_id !== id) applyObject(base, o.kind, o.object_id, o.value);
      const v = request.value;
      if (!v || typeof v !== "object" || !("kind" in v)) return 422;
      const collection: Collection =
        v.kind === "service"
          ? "services"
          : v.kind === "serviceGroup"
            ? "serviceGroups"
            : "addresses";
      if (remote && remote !== collection) applyObject(base, remote, id, null);
      const tags = await trx
        .selectFrom("service_tag_catalog")
        .select("names")
        .execute();
      const bound = await bindWorkloads(
        trx,
        owner.tenant,
        access,
        base,
        id,
        request.value,
        [conflict.ours, conflict.theirs].flatMap((v) =>
          v && typeof v === "object" && "workloads" in v ? v.workloads : [],
        ),
      );
      if (bound.status !== undefined) return bound.status;
      const valid = prepareObject(
        base,
        {
          verb: "object",
          collection,
          id,
          action: remote === collection ? "edit" : "create",
          value: bound.value,
        },
        tags.flatMap((t) => t.names),
      );
      if (valid.status !== 200 || !valid.value) return 422;
      if (collection === "addresses") {
        const value = valid.value as RuleBase["addresses"][number];
        const refused = asgPairRefusal(
          base.addresses,
          [...base.addresses.filter((o) => o.id !== id), value],
          value.kind === "externalAsg" ? "asgId" : "workloads",
          id,
        );
        if (refused) return refused;
      }
      const binding = newExternalAsgBinding(
        base.addresses.find((address) => address.id === id),
        valid.value,
      );
      const observed = binding
        ? await observedExternalAsg(trx, owner.tenant, binding)
        : undefined;
      if (binding && !observed) return 422;
      await archiveOperations(
        trx,
        "object",
        set.id,
        set.base_version,
        set.revision + 1,
        id,
      );
      const stamp = {
        set_id: set.id,
        author_id: owner.id,
        author_tenant: owner.tenant,
        object_id: id,
      };
      if (remote && remote !== collection)
        await trx
          .insertInto("object_operation")
          .values({
            ...stamp,
            revision: ++set.revision,
            verb: "delete",
            kind: remote,
            value: null,
          })
          .execute();
      await trx
        .insertInto("object_operation")
        .values({
          ...stamp,
          revision: ++set.revision,
          verb: remote === collection ? "edit" : "create",
          kind: collection,
          value: JSON.stringify(valid.value),
          ...(observed && { asg_pin: JSON.stringify(observed.asg) }),
        })
        .execute();
    } else if (request.choice !== "ours") return 422;
    else if (conflict.kind === "object") {
      // Keeping ours must not keep an External ASG object and a Managed ASG
      // on the same ASG.
      const published = await baseline(trx, set.base_version);
      const draft = structuredClone(published);
      for (const o of await objectOperations(trx, set.id))
        applyObject(draft, o.kind, o.object_id, o.value);
      const refused = asgPairRefusal(
        published.addresses,
        draft.addresses,
        draft.addresses.find((o) => o.id === id)?.kind === "managedAsg"
          ? "workloads"
          : "asgId",
        id,
      );
      if (refused) return refused;
    }
    await sql`update rebase_conflict set resolved_revision=${set.revision + 1},resolution=${JSON.stringify(request.choice === "edit" ? { choice: request.choice, value: request.value } : { choice: request.choice })}::jsonb,
      resolver_tenant=${owner.tenant},resolver_id=${owner.id} where id=${conflictId}`.execute(
      trx,
    );
    const policy = await baseline(trx, set.base_version);
    const stored = await trx
      .selectFrom("version_translation")
      .select(["inventory", "internal_address_space"])
      .where("version", "=", set.base_version)
      .executeTakeFirstOrThrow();
    const head = {
      ...policy,
      internalAddressSpace: [
        ...(stored.internal_address_space ?? defaultInternalAddressSpace),
      ],
    };
    // Other unresolved conflicts can still make the full Preview invalid.
    // Replay this draft for coverage and placement without requiring a ready Preview.
    const draft = await rebaseCandidate(trx, set, head, stored.inventory);
    if (set.rebase_positions.length) {
      const decision = set.rebase_positions.find(
        (p) => p.id === id && p.peer === conflict.peer,
      );
      if (
        decision &&
        conflict.kind === "position" &&
        request.choice !== "confirm"
      )
        decision.confirmed = request.choice === "above";
      await reviewPositions(trx, set, draft);
    }
    await advanceDraft(trx, set, set.base_version);
    const rules = new Set(
      conflict.kind === "rule" || conflict.kind === "position"
        ? [id, conflict.peer]
        : [],
    );
    const objects = new Set(conflict.kind === "object" ? [id] : []);
    const zones = new Set(conflict.kind === "zone" ? [id] : []);
    record({
      tenantId: owner.tenant,
      actorId: owner.id,
      actor: owner.name,
      kind: "changeSets",
      action: "resolveConflict",
      setId: set.id,
      subject:
        conflict.kind + " " + id + (conflict.peer ? " / " + conflict.peer : ""),
      reason:
        request.choice +
        " · conflict " +
        conflict.id +
        " · V" +
        String(conflict.theirs_version),
      result: "success",
      scopes: [
        ...(await changeSetScopes(trx, set.id)),
        ...rebaseScopes(head, stored.inventory, rules, objects, zones),
        ...rebaseScopes(draft.candidate, draft.pins, rules, objects, zones),
      ],
    });
    return 204;
  });
}

export async function editingElsewhere(
  db: Db,
  owner: Owner,
  kind: "rule" | "object" | "zone",
  id: string,
  access: CoverageAccess,
) {
  if (!access.instance) {
    const view = await draftVisibility(
      db,
      access,
      owner,
      await currentSet(db, owner, hasRole(access.grants, "editor")),
    );
    if (kind === "rule" && !view.visible.has(id)) return { touched: false };
    if (kind === "object" && !view.objects.some((o) => o.id === id))
      return { touched: false };
    if (
      kind === "zone" &&
      !view.zones.some(
        (z) => z.id === id || z.subnetId.toLowerCase() === id.toLowerCase(),
      )
    ) {
      // An onboarding candidate is referenceable by an editor in any Scope.
      const candidate =
        !view.allZones.some(
          (z) => z.subnetId.toLowerCase() === id.toLowerCase(),
        ) &&
        (
          await sql`select 1 from network_observation o join environment e on e.id=o.environment_id
          cross join lateral jsonb_array_elements(o.snapshot->'subnets') s
          where e.tenant_id=${owner.tenant} and lower(s->>'id')=lower(${id}) limit 1`.execute(
            db,
          )
        ).rows.length;
      if (!candidate) return { touched: false };
    }
  }
  const key = sql.ref("o." + kind + "_id"),
    table = sql.table(kind + "_operation");
  const matches =
    kind === "zone"
      ? sql`(${key}=${id} or lower(o.value->>'subnetId')=lower(${id}))`
      : sql`${key}=${id}`;
  const result = await sql<{
    touched: boolean;
  }>`select exists(select 1 from ${table} o join change_set s on s.id=o.set_id
    where s.tenant_id=${owner.tenant} and not s.discarded and ${matches}
    and not exists(select 1 from version_commit c where c.set_id=s.id)
    and not exists(select 1 from current_change_set c where c.set_id=s.id and c.tenant_id=${owner.tenant} and c.owner_id=${owner.id})) as touched`.execute(
    db,
  );
  return result.rows[0];
}
