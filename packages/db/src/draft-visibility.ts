import { folderOperations } from "./folder-layout.js";
import { readableRules } from "@nsgfw/engine";
import { defaultInternalAddressSpace } from "@nsgfw/model";
import { authoredRules, type CoverageAccess } from "./coverage-access.js";
import { versionVisibility } from "./version-visibility.js";
import { operationsAt, ownRuleEdits } from "./effective-operations.js";
import { rebaseCandidate, type Db, type OpenSet } from "./rebase.js";
import { baseline } from "./rule-edits.js";
import { pinnedInventory } from "./zone-onboarding.js";

import { participant } from "./change-sets.js";
export async function currentSet(
  db: Db,
  owner: { tenant: string; id: string },
  allowShared: boolean,
) {
  return db
    .selectFrom("current_change_set as c")
    .innerJoin("change_set as s", "s.id", "c.set_id")
    .selectAll("s")
    .select("c.token")
    .where("c.owner_id", "=", owner.id)
    .where("c.tenant_id", "=", owner.tenant)
    .where(participant(owner, allowShared))
    .where("s.discarded", "=", false)
    .executeTakeFirst();
}

export async function draftVisibility(
  db: Db,
  access: CoverageAccess,
  owner: { id: string; tenant: string },
  set?: Pick<OpenSet, "id" | "base_version">,
  revision?: number,
) {
  const version =
    set?.base_version ??
    (
      await db
        .selectFrom("rule_base_version")
        .select("number")
        .orderBy("number", "desc")
        .executeTakeFirstOrThrow()
    ).number;
  const base = await baseline(db, version);
  const stored = await db
    .selectFrom("version_translation")
    .select(["inventory", "internal_address_space"])
    .where("version", "=", version)
    .executeTakeFirst();
  const head = {
    ...base,
    internalAddressSpace: [
      ...(stored?.internal_address_space ?? defaultInternalAddressSpace),
    ],
  };
  const inventory = pinnedInventory(stored?.inventory, base.zones, []);
  const { candidate, pins, rules } = set
    ? await rebaseCandidate(db, set, head, inventory, revision)
    : { candidate: head, pins: inventory, rules: [] };
  const own = ownRuleEdits(rules, owner);
  const zones = candidate.zones.filter(access.canReadZone);
  const { visible } = access.instance
    ? { visible: new Set(candidate.rules.map((r) => r.id)) }
    : readableRules(
        candidate,
        pins,
        new Set(zones.map((z) => z.id)),
        await authoredRules(db, owner.tenant, owner.id, version),
        own,
      );
  return {
    rules: candidate.rules,
    operations: rules,
    visible,
    own,
    zones,
    allZones: candidate.zones,
    objects: [
      ...candidate.addresses,
      ...candidate.services,
      ...candidate.serviceGroups,
    ],
  };
}

/** A revision identifies one Edit in a Change set. The list and Preview use the
 * same projection, including for edits that Rebase subsequently archived. */
export async function visibleDraftEdits(
  db: Db,
  access: CoverageAccess,
  reader: { tenant: string; id: string },
  set: Pick<OpenSet, "id" | "base_version" | "revision">,
) {
  const visible = new Map<number, string>();
  const readableZoneEdits = new Set<number>();
  const view = await draftVisibility(db, access, reader, set, set.revision);
  const baselineRules = view.operations.some((op) => op.verb === "delete")
    ? (
        await versionVisibility(
          db,
          access,
          reader.tenant,
          reader.id,
          set.base_version,
        )
      ).rules
    : undefined;
  const last = new Map(view.operations.map((op) => [op.rule_id, op.revision]));
  for (const op of view.operations) {
    if (
      op.verb === "delete"
        ? !baselineRules?.has(op.rule_id)
        : !view.visible.has(op.rule_id)
    )
      continue;
    // An older name in a multi-edit Preview can belong to a previously hidden Rule.
    if (
      op.verb !== "delete" &&
      last.get(op.rule_id) !== op.revision &&
      !(
        await draftVisibility(db, access, reader, set, op.revision)
      ).visible.has(op.rule_id)
    )
      continue;
    visible.set(op.revision, op.author_id);
  }
  const objects = await db
    .selectFrom(operationsAt("object_operation", set.id, set.revision).as("op"))
    .select(["op.revision", "op.author_id"])
    .execute();
  for (const op of objects) visible.set(op.revision, op.author_id);
  const zones = await db
    .selectFrom(operationsAt("zone_operation", set.id, set.revision).as("op"))
    .select(["op.revision", "op.author_id", "op.value"])
    .execute();
  for (const op of zones) {
    if (access.canReadZone(op.value)) readableZoneEdits.add(op.revision);
    if (op.author_id === reader.id || readableZoneEdits.has(op.revision))
      visible.set(op.revision, op.author_id);
  }
  const space = await db
    .selectFrom(
      operationsAt("internal_space_operation", set.id, set.revision).as("op"),
    )
    .select(["revision", "author_id"])
    .where("author_id", "=", reader.id)
    .execute();
  for (const op of space) visible.set(op.revision, op.author_id);
  for (const op of await folderOperations(db, set.id, set.revision))
    if (
      access.instance ||
      !op.members.length ||
      op.members.some((id) => view.visible.has(id))
    )
      visible.set(op.revision, op.author_id);
  return { visible, readableZoneEdits };
}
