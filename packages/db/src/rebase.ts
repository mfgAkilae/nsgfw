import { sql, type Kysely, type Selectable } from "kysely";
import type { Rule, RuleBase } from "@nsgfw/model";
import {
  placementOverlap,
  resolveCoverage,
  type PlacementInventory,
} from "@nsgfw/engine";
import type { Database } from "./index.js";
import { baseline } from "./rule-edits.js";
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
} from "./effective-operations.js";
import {
  applyObject,
  type Collection,
  type LibraryObject,
} from "./object-edits.js";
import {
  rebaseRules,
  positionConflicts,
  type AuthoredOperation,
} from "./rebase-rules.js";

export type Db = Kysely<Database>;
export type OpenSet = Selectable<Database["change_set"]>;
export type ConflictKind = "rule" | "object" | "zone" | "position";
export type ConflictValue =
  | Rule
  | RuleBase["addresses" | "services" | "serviceGroups" | "zones"][number]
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
  set: OpenSet,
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
    .set({ revision: ++set.revision, base_version: version })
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
  candidate: Base,
  id: string,
  ops: Awaited<ReturnType<typeof objectOperations>>,
) {
  const latest = ops.findLast((op) => op.object_id === id);
  if (!latest) return;
  const { author_tenant, author_id } = latest;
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
        verb,
      })
      .execute();
    applyObject(candidate, kind, id, value);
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
      where c.number>${after} and c.number<=${through} and kind<>'setting' group by 1,2`.execute(
      db,
    )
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

/** Runs inside publication's exclusive lock, including sets that are not current. */
export async function rebaseOpenSets(
  db: Db,
  version: number,
  head: RuleBase,
  inventory: PlacementInventory,
) {
  // An older editor can hold just its owner row lock while applying an edit.
  // Acquire those locks before loading the operations or locking any set rows.
  const open = sql`not s.discarded and s.base_version<${version} and not exists(select 1 from version_commit c where c.set_id=s.id)`;
  await sql`select p.object_id from user_preferences p where exists(select 1 from change_set s where ${open}
    and (s.tenant_id,s.owner_id)=(p.tenant_id,p.object_id)) order by p.tenant_id,p.object_id for update`.execute(
    db,
  );
  const sets = (
    await sql<OpenSet>`select s.* from change_set s where ${open} order by s.id for update`.execute(
      db,
    )
  ).rows;
  for (const set of sets) {
    const base = await baseline(db, set.base_version);
    const rules = await ruleOperations(db, set.id),
      objects = await objectOperations(db, set.id);
    const zones = await zoneOperations(db, set.id);
    const merged = rebaseRules(base.rules, head.rules, rules);
    const ours = {
      ...structuredClone(base),
      rules: merged.ours,
      zones: replayZones(base.zones, zones),
    };
    const candidate = {
      ...structuredClone(head),
      rules: merged.rules,
      zones: replayZones(head.zones, zones),
    };
    for (const op of objects) {
      applyObject(ours, op.kind, op.object_id, op.value);
      applyObject(candidate, op.kind, op.object_id, op.value);
    }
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
      if (touch.kind === "object")
        await rebaseObject(db, set, head, ours, candidate, touch.id, objects);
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
          const value = {
            ...op.value,
            prefixes: remote?.prefixes ?? op.value.prefixes,
          };
          await archiveOperations(
            db,
            "zone",
            set.id,
            set.base_version,
            set.revision + 1,
            touch.id,
          );
          await db
            .insertInto("zone_operation")
            .values({
              set_id: set.id,
              zone_id: touch.id,
              revision: ++set.revision,
              author_id: op.author_id,
              author_tenant: op.author_tenant,
              verb,
              value: JSON.stringify(value),
              pins: "{}",
            })
            .execute();
          op.verb = verb;
          op.value = value;
          op.pins = {};
        }
      }
    }
    candidate.zones = replayZones(head.zones, zones);
    const onboard = zones.filter((z) => z.verb === "onboard");
    const pins = onboard.length
      ? pinnedInventory(
          inventory,
          head.zones,
          onboard.map((z) => z.pins),
        )
      : inventory;
    const space = await db
      .selectFrom("internal_space_operation")
      .select("prefixes")
      .where("set_id", "=", set.id)
      .orderBy("revision", "desc")
      .limit(1)
      .executeTakeFirst();
    if (space) candidate.internalAddressSpace = space.prefixes;
    let intersects: ReturnType<typeof placementOverlap> | undefined;
    const positions = positionConflicts(
      merged.ours,
      merged.rules,
      merged.placed,
      (a, b) => {
        intersects ??= draftOverlap(candidate, pins);
        return intersects(a, b);
      },
      { base: base.rules, head: head.rules, moved },
    );
    const order = (rows: Rule[]) => new Map(rows.map((r, i) => [r.id, i]));
    const baseOrder = order(base.rules),
      headOrder = order(head.rules);
    function precedes(index: Map<string, number>, a: string, b: string) {
      const first = index.get(a),
        second = index.get(b);
      return first === undefined || second === undefined
        ? null
        : first < second;
    }
    for (const p of positions) {
      await record(
        db,
        set,
        version,
        "position",
        p.id,
        p.peer,
        precedes(baseOrder, p.id, p.peer),
        precedes(headOrder, p.id, p.peer),
        p.above,
      );
    }
    if (rules.length) await replaceRuleOperations(db, set, merged.normalized);
    await advanceDraft(db, set, version);
  }
}
