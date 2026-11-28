import { readableRules } from "@nsgfw/engine";
import { defaultInternalAddressSpace } from "@nsgfw/model";
import { authoredRules, type CoverageAccess } from "./coverage-access.js";
import { ruleOperations, ownRuleEdits } from "./effective-operations.js";
import { rebaseCandidate, type Db, type OpenSet } from "./rebase.js";
import { baseline } from "./rule-edits.js";
import { pinnedInventory } from "./zone-onboarding.js";

export async function currentSet(
  db: Db,
  owner: { tenant: string; id: string },
) {
  return db
    .selectFrom("current_change_set as c")
    .innerJoin("change_set as s", "s.id", "c.set_id")
    .selectAll("s")
    .select("c.token")
    .where("c.owner_id", "=", owner.id)
    .where("c.tenant_id", "=", owner.tenant)
    .where("s.discarded", "=", false)
    .executeTakeFirst();
}

export async function draftVisibility(
  db: Db,
  access: CoverageAccess,
  owner: { id: string; tenant: string },
  set?: OpenSet,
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
  const { candidate, pins } = set
    ? await rebaseCandidate(db, set, head, inventory)
    : { candidate: head, pins: inventory };
  const own = set
    ? ownRuleEdits(await ruleOperations(db, set.id), owner)
    : new Set<string>();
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
